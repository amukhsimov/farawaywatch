import { api, ApiError } from "./api";

const WORKERS = 3;
const URGENT_CHUNKS = 2; // chunks sent one at a time after a demand
const RETRY_DELAY_MS = 2000;
const RATE_WINDOW_MS = 10_000;

export interface UploadStats {
  done: number;
  total: number;
  bytesPerSecond: number;
}

/**
 * Uploads a local file in chunks, in whatever order the server needs them.
 *
 * Order of work: first and last chunks (container headers and indexes such as
 * the MP4 `moov` box or MKV cues), then sequentially from the "focus" chunk.
 * The server moves the focus with `demand` messages when a viewer needs a part
 * that is not uploaded yet (for example after seeking forward). Then all other
 * uploads are aborted and the demanded chunk and the one after it are sent one
 * at a time, so they get the whole uplink and the viewer waits as little as
 * possible. After that the workers continue in parallel from the focus.
 */
export class Uploader {
  private readonly have: Uint8Array;
  private readonly inflight = new Map<number, AbortController>();
  private readonly priority: number[];
  private focus = 0;
  private urgent: number[] = [];
  private running = false;
  private startedAt = 0;
  private done = 0;
  private samples: { at: number; bytes: number }[] = [];
  onProgress: (stats: UploadStats) => void = () => {};
  onError: (message: string) => void = () => {};
  onComplete: () => void = () => {};

  constructor(
    private readonly file: File,
    readonly mediaId: string,
    private readonly token: string,
    private readonly chunkSize: number,
    private readonly nChunks: number,
    present: [number, number][] = [],
  ) {
    this.have = new Uint8Array(nChunks);
    for (const [start, end] of present) {
      for (let i = start; i < end; i++) this.have[i] = 1;
    }
    this.done = this.have.reduce((sum, v) => sum + v, 0);
    const tail = Math.max(0, nChunks - 2);
    this.priority = [0, 1, tail, tail + 1].filter((i, pos, all) => i < nChunks && all.indexOf(i) === pos);
  }

  get complete(): boolean {
    return this.done >= this.nChunks;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startedAt = performance.now();
    for (let i = 0; i < WORKERS; i++) void this.worker();
    this.report();
  }

  stop(): void {
    this.running = false;
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
  }

  /** Server asks for chunk `index` next. */
  demand(index: number): void {
    if (index < 0 || index >= this.nChunks) return;
    this.focus = index;
    if (this.have[index] || this.urgent.includes(index)) return;
    this.urgent = [];
    for (let i = index; i < Math.min(this.nChunks, index + URGENT_CHUNKS); i++) {
      if (!this.have[i]) this.urgent.push(i);
    }
    for (const [chunk, controller] of this.inflight) {
      if (!this.urgent.includes(chunk)) {
        controller.abort();
        this.inflight.delete(chunk);
      }
    }
  }

  private pick(): number {
    this.urgent = this.urgent.filter((i) => !this.have[i]);
    if (this.urgent.length) {
      // One request at a time so the demanded chunk gets the whole uplink.
      if (this.urgent.some((i) => this.inflight.has(i))) return -1;
      return this.urgent[0];
    }
    for (const i of this.priority) {
      if (!this.have[i] && !this.inflight.has(i)) return i;
    }
    for (let i = this.focus; i < this.nChunks; i++) {
      if (!this.have[i] && !this.inflight.has(i)) return i;
    }
    for (let i = 0; i < this.focus; i++) {
      if (!this.have[i] && !this.inflight.has(i)) return i;
    }
    return -1;
  }

  private async worker(): Promise<void> {
    while (this.running && !this.complete) {
      const index = this.pick();
      if (index < 0) {
        await sleep(100);
        continue;
      }
      const controller = new AbortController();
      this.inflight.set(index, controller);
      const start = index * this.chunkSize;
      const blob = this.file.slice(start, Math.min(this.file.size, start + this.chunkSize));
      try {
        await api.putChunk(this.mediaId, index, this.token, blob, controller.signal);
        if (!this.have[index]) {
          this.have[index] = 1;
          this.done++;
          this.samples.push({ at: performance.now(), bytes: blob.size });
        }
        this.report();
      } catch (err) {
        if (controller.signal.aborted) continue;
        const message = err instanceof Error ? err.message : String(err);
        this.onError(message);
        if (err instanceof ApiError && [403, 404, 410].includes(err.status)) {
          this.stop();
          return;
        }
        await sleep(RETRY_DELAY_MS);
      } finally {
        if (this.inflight.get(index) === controller) this.inflight.delete(index);
      }
    }
    if (this.complete && this.running) {
      this.running = false;
      this.onComplete();
    }
  }

  private report(): void {
    const now = performance.now();
    this.samples = this.samples.filter((s) => now - s.at < RATE_WINDOW_MS);
    const bytes = this.samples.reduce((sum, s) => sum + s.bytes, 0);
    const span = Math.max(1000, Math.min(RATE_WINDOW_MS, now - this.startedAt));
    this.onProgress({ done: this.done, total: this.nChunks, bytesPerSecond: (bytes * 1000) / span });
  }
}

/** SHA-256 of the first chunk, to verify that a resumed upload uses the same file. */
export async function headDigest(file: File, chunkSize: number): Promise<string> {
  if (!crypto?.subtle) return ""; // not a secure context (plain http); server skips the check
  const buffer = await file.slice(0, Math.min(file.size, chunkSize)).arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
