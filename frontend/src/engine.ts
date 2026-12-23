import type { FragSource } from "./sources";
import type { FragMeta } from "./types";

const KEEP_BEHIND = 30; // seconds kept behind the playhead
const MIN_AHEAD = 12;
const END_EPS = 0.5; // the stream counts as complete this close to the end
const EPS = 1e-3;
const RETRY_MS = 1500;
/** Holes in the buffered data up to this long are stepped over (a track that starts late, etc.). */
const MAX_HOLE = 1.0;
/** A re-encoded version replaces what is buffered from this far ahead of the playhead. */
const REPLACE_MARGIN = 2.5;
/** Buffered data ending this far short of where the walk has got to means some of it is gone. */
const LOST_MARGIN = 1.5;

export interface EngineOptions {
  video: HTMLVideoElement;
  duration: number;
  source: FragSource;
  /** Seconds to buffer ahead of the playhead before fetching pauses. */
  maxAhead: number;
  onError?: (message: string) => void;
}

/**
 * Plays a movie out of fragments through Media Source Extensions.
 *
 * Fragments carry their position on the movie timeline (the run's start is the
 * SourceBuffer's timestampOffset), so pieces of different runs - after seeks or
 * quality changes - land where they belong in one buffer. The engine walks
 * forward from where playback is: it appends the fragment covering its cursor,
 * moves the cursor to that fragment's end, and repeats until enough is buffered.
 */
export class Engine {
  readonly duration: number;
  private readonly video: HTMLVideoElement;
  private readonly source: FragSource;
  private readonly mediaSource = new MediaSource();
  private readonly objectUrl: string;
  private readonly opened: Promise<void>;
  private readonly unsubscribe: () => void;
  private readonly onErrorCallback?: (message: string) => void;
  private readonly handledFloors = new Set<number>();

  private sourceBuffer: SourceBuffer | null = null;
  private bufferMime = "";
  /** Run whose init segment the SourceBuffer currently holds. */
  private activeRun: number | null = null;
  /** Movie time up to which fragments were appended in the current walk. */
  private cursor: number | null = null;
  /** From here up to the cursor the walk vouches for the buffer; moves up when old data is freed. */
  private walkStart = 0;
  /** Where the buffered data was last found to end short of the cursor. */
  private lostAt: number | null = null;
  /** Where playback is (or is about to be). */
  private target = 0;
  /** Changes whenever the cursor is repositioned; invalidates work in flight. */
  private generation = 0;
  private maxAhead: number;
  private pumping = false;
  private pumpAgain = false;
  private destroyed = false;
  private failed = false;
  private retryTimer: number | undefined;

  constructor(opts: EngineOptions) {
    this.video = opts.video;
    this.source = opts.source;
    this.duration = opts.duration;
    this.maxAhead = opts.maxAhead;
    this.onErrorCallback = opts.onError;
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.opened = new Promise((resolve) => {
      this.mediaSource.addEventListener(
        "sourceopen",
        () => {
          this.mediaSource.duration = opts.duration;
          resolve();
        },
        { once: true },
      );
    });
    for (const id of this.source.index.runIds()) this.handledFloors.add(id);
    this.unsubscribe = this.source.index.onChange(() => this.onIndexChange());
    this.video.addEventListener("error", this.onVideoError);
    this.video.src = this.objectUrl;
  }

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    this.unsubscribe();
    window.clearTimeout(this.retryTimer);
    this.video.removeEventListener("error", this.onVideoError);
    this.video.removeAttribute("src");
    this.video.load();
    URL.revokeObjectURL(this.objectUrl);
  }

  /** Seconds of data buffered from `t` onwards, looking past small holes. */
  bufferedAhead(t: number): number {
    const ranges = this.video.buffered;
    let end = t;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.end(i) <= end) continue;
      if (ranges.start(i) > end + MAX_HOLE) break;
      end = ranges.end(i);
    }
    return end - t;
  }

  /**
   * Where playback at `t` can actually proceed: `t` itself, or the start of the
   * buffered data right after it when `t` sits in a small hole that will not be
   * filled (everything around it has been appended already).
   */
  snap(t: number): number {
    if (this.cursor === null || t < this.walkStart - 0.05) return t;
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.end(i) <= t + 0.1) continue;
      const start = ranges.start(i);
      if (start <= t) return t;
      return start - t <= MAX_HOLE && start < this.cursor - EPS ? start + 0.001 : t;
    }
    return t;
  }

  /** Called regularly with the position playback is at; keeps data flowing around it. */
  ensure(t: number): void {
    if (this.destroyed || this.failed) return;
    t = Math.min(Math.max(0, t), this.duration);
    this.target = t;
    const cursor = this.cursor;
    if (cursor === null || t < this.walkStart - 0.05 || t > cursor + 0.05) {
      // Playback moved outside of the current walk: start a new one at `t`, or
      // right after what is already buffered there.
      const range = this.rangeAt(t);
      this.walkStart = t;
      this.cursor = range ? Math.max(t, range.end - EPS) : t;
      this.lostAt = null;
      this.generation++;
    } else {
      // What the walk appended may be gone again: the browser frees memory on its
      // own when its buffer fills up. Go on from where the data really ends.
      const have = t + this.bufferedAhead(t);
      if (this.lostAt !== null && have > this.lostAt + 0.5) this.lostAt = null;
      if (have < cursor - LOST_MARGIN && this.lostAt === null) {
        this.lostAt = have; // still short after this? Then the gap is in the movie itself.
        this.walkStart = t;
        this.cursor = Math.max(t, have - EPS);
        this.generation++;
      }
    }
    void this.pump();
  }

  // ------------------------------------------------------------------ walking

  private onIndexChange(): void {
    const index = this.source.index;
    for (const id of index.runIds()) {
      if (this.handledFloors.has(id)) continue;
      const run = index.run(id);
      if (!run || !index.firstFrag(id)) continue; // wait until its first fragment exists
      this.handledFloors.add(id);
      // The host re-encodes from run.start with other settings. What is buffered
      // past that point is the old version: go back and let the new one replace
      // it. The old data stays playable until then, so nothing stalls.
      if (run.floor && this.cursor !== null) {
        const from = Math.max(run.start, this.target + REPLACE_MARGIN);
        if (from < this.cursor - 0.05) {
          this.cursor = from;
          this.generation++;
        }
      }
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.walk();
      } while (this.pumpAgain && !this.destroyed && !this.failed);
    } catch (err) {
      this.fail(err);
    } finally {
      this.pumping = false;
    }
  }

  private async walk(): Promise<void> {
    await this.opened;
    for (;;) {
      if (this.destroyed || this.failed || this.cursor === null) return;

      const generation = this.generation;
      const cursor = this.cursor;
      if (cursor - this.target >= this.maxAhead) return; // enough for now; ensure() resumes us

      const frag = this.source.index.locate(cursor + EPS);
      if (!frag) {
        // This close to the end nothing but a short last piece can follow; if it is
        // not there, the stream is complete (should it still arrive, it is appended).
        if (cursor >= this.duration - END_EPS) await this.endOfStream();
        else this.source.want(cursor);
        return; // a change of the index wakes us up
      }

      let data: Uint8Array;
      try {
        data = await this.source.data(frag);
      } catch {
        if (generation === this.generation) this.retryLater();
        return;
      }
      if (generation !== this.generation) continue;

      const appended = await this.append(frag, data, generation);
      if (generation !== this.generation) continue;
      if (!appended) {
        this.retryLater();
        return;
      }
      this.cursor = Math.max(frag.end, cursor + EPS);
      await this.evict(false);
    }
  }

  private retryLater(): void {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => void this.pump(), RETRY_MS);
  }

  // ------------------------------------------------------------ SourceBuffer

  private async append(frag: FragMeta, data: Uint8Array, generation: number): Promise<boolean> {
    const run = this.source.index.run(frag.run);
    if (!run) return false;

    if (this.activeRun !== run.id) {
      let init: Uint8Array;
      try {
        init = await this.source.init(run.id);
      } catch {
        return false;
      }
      if (generation !== this.generation || this.destroyed) return false;
      if (this.mediaSource.readyState === "closed") return false;

      if (!this.sourceBuffer) {
        if (!MediaSource.isTypeSupported(run.mime)) {
          throw new Error(`Браузер не может воспроизвести этот формат (${run.mime})`);
        }
        this.sourceBuffer = this.mediaSource.addSourceBuffer(run.mime);
      } else {
        await this.idle();
        if (this.bufferMime !== run.mime) this.sourceBuffer.changeType(run.mime);
      }
      this.bufferMime = run.mime;
      await this.idle();
      try {
        this.sourceBuffer.abort(); // reset the parser before switching timelines
      } catch {
        /* not allowed after endOfStream(); the parser is idle then anyway */
      }
      this.sourceBuffer.timestampOffset = run.start;
      await this.appendBytes(init);
      this.activeRun = run.id;
    }

    await this.appendBytes(data);
    return true;
  }

  private async appendBytes(data: Uint8Array): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb) return;
    for (;;) {
      await this.idle();
      if (this.destroyed) return;
      try {
        sb.appendBuffer(data as BufferSource);
        await this.idle();
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "QuotaExceededError") {
          // The browser's buffer is full: keep less ahead and free what we can.
          const ahead = (this.cursor ?? this.target) - this.target;
          this.maxAhead = Math.max(MIN_AHEAD, Math.min(this.maxAhead, ahead * 0.8));
          if (!(await this.evict(true))) await sleep(500);
          continue;
        }
        throw err;
      }
    }
  }

  private async remove(start: number, end: number): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb || this.mediaSource.readyState === "closed") return;
    await this.idle();
    sb.remove(start, end);
    await this.idle();
  }

  /** Frees data far behind playback and, under pressure, islands playback is not using. */
  private async evict(force: boolean): Promise<boolean> {
    const sb = this.sourceBuffer;
    if (!sb || this.mediaSource.readyState === "closed") return false;
    await this.idle();
    const ranges = sb.buffered;
    if (ranges.length === 0) return false;
    // Normally keep some history for instant seeks back; under pressure almost none.
    const behind = this.target - (force ? 3 : KEEP_BEHIND);
    if (ranges.start(0) < behind - (force ? 0.5 : 5)) {
      await this.remove(0, behind);
      this.forgetRemoved();
      return true;
    }
    if (force) {
      const cursor = this.cursor ?? this.target;
      for (let i = ranges.length - 1; i >= 0; i--) {
        const start = ranges.start(i);
        const end = ranges.end(i);
        const inUse = start <= cursor + 0.1 && end >= this.target - 0.1;
        if (!inUse) {
          await this.remove(start, end);
          this.forgetRemoved();
          return true;
        }
      }
    }
    return false;
  }

  /**
   * After data was removed the walk no longer covers it: a seek back to there has
   * to load it again. (The browser drops whole groups of pictures, so what is left
   * may begin later than the removal ended.)
   */
  private forgetRemoved(): void {
    const range = this.rangeAt(this.target);
    const from = range ? range.start : this.target;
    if (from > this.walkStart) this.walkStart = from;
  }

  private async endOfStream(): Promise<void> {
    await this.idle();
    if (this.mediaSource.readyState === "open" && this.sourceBuffer) {
      try {
        this.mediaSource.endOfStream();
      } catch {
        /* a later append reopens the stream anyway */
      }
    }
  }

  private idle(): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb || !sb.updating) return Promise.resolve();
    return new Promise((resolve) => sb.addEventListener("updateend", () => resolve(), { once: true }));
  }

  private rangeAt(t: number): { start: number; end: number } | null {
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t + 0.1 && ranges.end(i) > t) return { start: ranges.start(i), end: ranges.end(i) };
    }
    return null;
  }

  // ------------------------------------------------------------------ errors

  private readonly onVideoError = () => {
    const error = this.video.error;
    if (error && !this.destroyed) this.fail(new Error(error.message || `код ${error.code}`));
  };

  private fail(err: unknown): void {
    if (this.destroyed || this.failed) return;
    this.failed = true;
    const message = err instanceof Error ? err.message : String(err);
    this.onErrorCallback?.(`Не удалось воспроизвести поток: ${message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
