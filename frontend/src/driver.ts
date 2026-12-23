import type { Engine } from "./engine";

/**
 * What the sync loop needs from a player, whatever is behind it: the own
 * <video> fed through Media Source Extensions, or an embedded YouTube player.
 */
export interface PlaybackDriver {
  /** Length of the movie in seconds; 0 while it is not known yet. */
  readonly duration: number;
  /** Set by the sync loop: the browser refused to start playback without a click. */
  onAutoplayBlocked: () => void;
  /** Local playback position in movie time. */
  position(): number;
  /** Playback is wanted but cannot advance right now (no data yet, or an ad is on). */
  starving(): boolean;
  /** Standing at `target` with enough loaded to start playing. */
  ready(target: number, readyAhead: number): boolean;
  /** Loads what is needed around `position`; called on every tick, joined or not. */
  prepare(position: number): void;
  /** Moves local playback toward the room state; called a few times a second once joined. */
  steer(target: number, playing: boolean): void;
  /** The synchronized start moment has come: play from `position` now. */
  startAt(position: number): void;
  /** Immediate local feedback for the user's own pause, before the server echoes it. */
  pauseLocal(): void;
  /** Immediate local feedback for the user's own seek. */
  seekLocal(position: number): void;
}

const SOFT_DRIFT = 0.03; // drift (s) at which correction by playbackRate begins...
const SETTLED_DRIFT = 0.006; // ...and the drift at which it ends
const MAX_RATE_DELTA = 0.1;
const MIN_RATE_DELTA = 0.015;
const HOLD_AHEAD = 0.25; // when this far ahead of the room, wait instead of slowing down
const MAX_HOLD = 3; // ahead by more than this: seek back instead of waiting
const SEEK_BEHIND = 1.0; // behind by more than this: seek instead of speeding up
const JUMP_AHEAD = 0.5; // how far ahead of the room a catch-up seek lands
const PAUSED_TOLERANCE = 0.002;

/** The page's own <video>, filled with fragments by an Engine. */
export class MseDriver implements PlaybackDriver {
  onAutoplayBlocked: () => void = () => {};
  private lastHardSeek = 0;
  private correcting = false;
  /** Where the player was last put while paused. */
  private pausedAt: number | null = null;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly engine: Engine,
  ) {}

  get duration(): number {
    return this.engine.duration;
  }

  position(): number {
    return this.video.currentTime;
  }

  starving(): boolean {
    return this.video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
  }

  ready(target: number, readyAhead: number): boolean {
    const engine = this.engine;
    const positioned = Math.abs(this.video.currentTime - engine.snap(target)) < 0.5;
    // Close to the end there is less left than the usual start buffer asks for.
    const needed = Math.min(readyAhead, engine.duration - target - 1);
    return positioned && engine.bufferedAhead(target) >= needed;
  }

  prepare(position: number): void {
    this.engine.ensure(position);
  }

  steer(target: number, playing: boolean): void {
    const video = this.video;
    const engine = this.engine;
    if (!playing) {
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      // Paused means the very same frame for everyone, not just roughly the same place.
      // The first positioning is unconditional: whoever pressed pause may already show
      // the next frame although its clock reads the agreed time.
      // At the very end the last frame is already on screen; a seek there would replace
      // it with an earlier one, so the end is only ever approached to within a millisecond.
      const end = Number.isFinite(video.duration) ? video.duration - 0.001 : Infinity;
      const at = Math.min(engine.snap(target), end);
      const first = this.pausedAt !== at && !video.ended;
      if (!video.seeking && (first || Math.abs(video.currentTime - at) > PAUSED_TOLERANCE)) {
        video.currentTime = at;
        this.pausedAt = at;
      }
      return;
    }
    this.pausedAt = null;

    // The movie ran out a moment before the server said so. Nothing to steer, and
    // calling play() now would make the browser jump back to the beginning.
    if (video.ended || target >= engine.duration - 0.05) return;

    // Stuck in front of a small hole in the data (e.g. a track that starts late): step over it.
    if (!video.seeking && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      const over = engine.snap(video.currentTime);
      if (over > video.currentTime + 0.01) video.currentTime = over;
    }

    const drift = video.currentTime - target;
    const now = performance.now();
    if (drift > MAX_HOLD || drift < -SEEK_BEHIND) {
      if (!video.seeking && now - this.lastHardSeek > 2000) {
        this.lastHardSeek = now;
        // Aim slightly ahead: by the time the data is there the room has moved on,
        // and being ahead is corrected exactly by waiting (see below).
        const aim = Math.min(target + JUMP_AHEAD, Math.max(target, engine.duration - 0.2));
        video.currentTime = engine.snap(aim);
      }
      video.playbackRate = 1;
    } else if (drift > HOLD_AHEAD) {
      // Ahead of the room (right after joining or a catch-up seek): stand still until it arrives.
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      return;
    } else {
      // Ahead of the room -> slightly slower, behind -> slightly faster. Once it
      // starts, the correction runs until the drift is gone, not merely tolerable.
      if (Math.abs(drift) > SOFT_DRIFT) this.correcting = true;
      else if (Math.abs(drift) < SETTLED_DRIFT) this.correcting = false;
      if (this.correcting) {
        const delta = Math.min(MAX_RATE_DELTA, Math.max(MIN_RATE_DELTA, Math.abs(drift) * 0.5));
        video.playbackRate = 1 - Math.sign(drift) * delta;
      } else {
        video.playbackRate = 1;
      }
    }
    if (video.paused && !video.seeking) this.play();
  }

  startAt(position: number): void {
    const at = this.engine.snap(position);
    if (Math.abs(this.video.currentTime - at) > 0.05) this.video.currentTime = at;
    this.play();
  }

  pauseLocal(): void {
    if (!this.video.paused) this.video.pause();
  }

  seekLocal(position: number): void {
    this.video.currentTime = position;
    this.engine.ensure(position);
  }

  private play(): void {
    this.video.play().catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "NotAllowedError") this.onAutoplayBlocked();
    });
  }
}
