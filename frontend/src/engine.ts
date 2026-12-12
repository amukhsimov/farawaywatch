import { api } from "./api";
import { parseInit } from "./mp4";

const MAX_AHEAD_DEFAULT = 60; // seconds buffered ahead of the playhead before reading pauses
const MIN_AHEAD = 15;
const KEEP_BEHIND = 20; // seconds kept behind the playhead
const REACH_TOLERANCE = 12; // a running stream that will reach `t` within this many seconds is reused
const RETRY_MS = 1500;

export interface EngineOptions {
  video: HTMLVideoElement;
  roomId: string;
  mediaId: string;
  duration: number;
  audioIndex: number | null;
  onNotice?: (message: string | null) => void;
  onError?: (message: string) => void;
}

/**
 * Streams the room's media into a <video> element through Media Source Extensions.
 *
 * The server sends fragmented MP4 starting at any requested time with the
 * original timestamps, so data from different requests (after seeks) can be
 * appended to one SourceBuffer and lands at the right place on the timeline.
 * Only one request runs at a time; it is replaced when the playhead moves to
 * a place this request will not reach soon.
 */
export class StreamEngine {
  private readonly video: HTMLVideoElement;
  private readonly mediaSource = new MediaSource();
  private readonly objectUrl: string;
  private sourceBuffer: SourceBuffer | null = null;
  private controller: AbortController | null = null;
  private generation = 0;
  private streamStart = 0;
  private frontier = 0;
  private streamActive = false;
  private transcodeVideo = false;
  private maxAhead = MAX_AHEAD_DEFAULT;
  private destroyed = false;
  private retryTimer: number | undefined;
  readonly ready: Promise<void>;

  constructor(private readonly opts: EngineOptions) {
    this.video = opts.video;
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.ready = new Promise((resolve) => {
      this.mediaSource.addEventListener(
        "sourceopen",
        () => {
          this.mediaSource.duration = opts.duration;
          resolve();
        },
        { once: true },
      );
    });
    this.video.addEventListener("error", this.onVideoError);
    this.video.src = this.objectUrl;
  }

  private readonly onVideoError = () => {
    const error = this.video.error;
    if (!error || this.destroyed) return;
    this.opts.onError?.(`Браузер не смог воспроизвести поток: ${error.message || `код ${error.code}`}`);
  };

  get duration(): number {
    return this.opts.duration;
  }

  destroy(): void {
    this.destroyed = true;
    this.video.removeEventListener("error", this.onVideoError);
    this.generation++;
    this.controller?.abort();
    window.clearTimeout(this.retryTimer);
    this.video.removeAttribute("src");
    this.video.load();
    URL.revokeObjectURL(this.objectUrl);
  }

  /** Seconds of contiguous data buffered from `t` onwards. */
  bufferedAhead(t: number): number {
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t + 0.1 && ranges.end(i) > t) return ranges.end(i) - t;
    }
    return 0;
  }

  /** Make sure the data around `t` is buffered or being fetched. */
  ensure(t: number): void {
    if (this.destroyed || this.mediaSource.readyState === "closed") return;
    t = Math.min(Math.max(0, t), this.duration);
    if (this.duration - t < 0.5) return;

    const range = this.rangeAt(t);
    if (range && range.end >= this.duration - 0.5) return; // buffered to the end

    if (this.streamActive) {
      const feedsRange = range && this.frontier >= range.start - 0.05 && this.frontier <= range.end + 0.5;
      const willReach = t >= this.streamStart - 0.05 && t <= this.frontier + REACH_TOLERANCE;
      if (feedsRange || willReach) return;
    }
    // Continue from the end of what is already buffered at `t`, or start at `t`.
    void this.startStream(range && range.end - t > 1 ? range.end : t);
  }

  private rangeAt(t: number): { start: number; end: number } | null {
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t + 0.1 && ranges.end(i) > t) return { start: ranges.start(i), end: ranges.end(i) };
    }
    return null;
  }

  private async startStream(t: number): Promise<void> {
    // Mark the request as active right away so ensure() calls made while we
    // wait for the MediaSource do not start duplicates.
    this.streamStart = t;
    this.frontier = t;
    this.streamActive = true;
    await this.ready;
    if (this.destroyed) return;
    const generation = ++this.generation;
    this.controller?.abort();
    window.clearTimeout(this.retryTimer);
    const controller = new AbortController();
    this.controller = controller;
    this.streamStart = t;
    this.frontier = t;

    if (this.sourceBuffer && this.mediaSource.readyState === "open") {
      // Drop any half-parsed fragment of the previous request.
      try {
        this.sourceBuffer.abort();
      } catch {
        /* ignore */
      }
    }

    try {
      const url = api.streamUrl(this.opts.roomId, this.opts.mediaId, t, this.opts.audioIndex, this.transcodeVideo);
      const resp = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!resp.ok || !resp.body) {
        let message = `Ошибка потока (${resp.status})`;
        try {
          message = (await resp.json()).detail ?? message;
        } catch {
          /* ignore */
        }
        throw new StreamError(message, resp.status < 500);
      }
      const tsOffset = Number(resp.headers.get("X-Timestamp-Offset") ?? "10");
      const reader = resp.body.getReader();
      let pending: Uint8Array<ArrayBuffer> | null = this.sourceBuffer ? null : new Uint8Array(0);

      while (generation === this.generation) {
        await this.backpressure(generation);
        if (generation !== this.generation) break;
        const { done, value } = await reader.read();
        if (done) break;
        let data: Uint8Array = value;
        if (pending) {
          // First request: wait for the init segment to learn the codecs.
          pending = concat(pending, value);
          const init = parseInit(pending);
          if (!init) continue;
          if (!this.createSourceBuffer(init.video, init.audio, tsOffset)) {
            controller.abort();
            if (!this.transcodeVideo && init.video && !isSupported(`video/mp4; codecs="${init.video}"`)) {
              this.transcodeVideo = true;
              this.opts.onNotice?.("Браузер не поддерживает кодек видео, сервер перекодирует его (нагружает CPU)");
              void this.startStream(t);
            } else {
              this.opts.onError?.(`Браузер не может воспроизвести этот файл (${init.video}, ${init.audio})`);
            }
            return;
          }
          data = pending;
          pending = null;
        }
        await this.append(data, generation);
        this.updateFrontier();
      }
      if (generation === this.generation) {
        reader.cancel().catch(() => {});
        this.streamActive = false;
        this.updateFrontier();
        if (this.frontier >= this.duration - 1 && this.mediaSource.readyState === "open") {
          await this.waitIdle();
          if (generation === this.generation && this.mediaSource.readyState === "open") {
            try {
              this.mediaSource.endOfStream();
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch (err) {
      if (controller.signal.aborted || generation !== this.generation || this.destroyed) return;
      this.streamActive = false;
      if (err instanceof StreamError && err.fatal) {
        this.opts.onError?.(err.message);
        return;
      }
      // Network hiccup: continue from what we have.
      this.retryTimer = window.setTimeout(() => {
        if (generation === this.generation && !this.destroyed) void this.startStream(this.frontier);
      }, RETRY_MS);
    }
  }

  private createSourceBuffer(video: string | null, audio: string | null, tsOffset: number): boolean {
    const codecs = [video, audio].filter(Boolean).join(",");
    const mime = `video/mp4; codecs="${codecs}"`;
    if (!video || !isSupported(mime)) return false;
    const sb = this.mediaSource.addSourceBuffer(mime);
    sb.timestampOffset = -tsOffset;
    this.sourceBuffer = sb;
    return true;
  }

  private async append(data: Uint8Array, generation: number): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb) return;
    for (;;) {
      await this.waitIdle();
      if (generation !== this.generation || this.destroyed) return;
      try {
        sb.appendBuffer(data as BufferSource);
        await this.waitIdle();
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "QuotaExceededError") {
          // The browser's buffer is full: keep less ahead and free what we can.
          const ahead = this.frontier - this.video.currentTime;
          this.maxAhead = Math.max(MIN_AHEAD, Math.min(this.maxAhead, ahead * 0.8));
          if (!(await this.evict(true))) await sleep(500);
          continue;
        }
        throw err;
      }
    }
  }

  private async backpressure(generation: number): Promise<void> {
    while (generation === this.generation && !this.destroyed) {
      await this.evict(false);
      if (this.frontier - this.video.currentTime < this.maxAhead) return;
      await sleep(500);
    }
  }

  /** Remove data far behind the playhead (and, under pressure, unrelated islands ahead). */
  private async evict(force: boolean): Promise<boolean> {
    const sb = this.sourceBuffer;
    if (!sb || this.mediaSource.readyState !== "open") return false;
    await this.waitIdle();
    const now = this.video.currentTime;
    const ranges = sb.buffered;
    if (ranges.length === 0) return false;
    const behind = now - KEEP_BEHIND;
    if (ranges.start(0) < behind - 5) {
      sb.remove(0, behind);
      await this.waitIdle();
      return true;
    }
    if (force) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const start = ranges.start(i);
        const end = ranges.end(i);
        const holdsPlayhead = start <= now + 0.1 && end > now;
        const holdsFrontier = start <= this.frontier + 0.1 && end >= this.frontier - 0.1;
        if (!holdsPlayhead && !holdsFrontier) {
          sb.remove(start, end);
          await this.waitIdle();
          return true;
        }
      }
    }
    return false;
  }

  private updateFrontier(): void {
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= this.frontier + 0.3 && ranges.end(i) > this.frontier) {
        this.frontier = ranges.end(i);
      }
    }
  }

  private waitIdle(): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb || !sb.updating) return Promise.resolve();
    return new Promise((resolve) => sb.addEventListener("updateend", () => resolve(), { once: true }));
  }
}

class StreamError extends Error {
  constructor(
    message: string,
    readonly fatal: boolean,
  ) {
    super(message);
  }
}

function isSupported(mime: string): boolean {
  return typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(mime);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
