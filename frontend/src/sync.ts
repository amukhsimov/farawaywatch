import type { Playback } from "./api";
import type { Engine } from "./engine";
import type { RoomSocket } from "./socket";

const TICK_MS = 250;
const SOFT_DRIFT = 0.03; // drift (s) at which correction by playbackRate begins...
const SETTLED_DRIFT = 0.006; // ...and the drift at which it ends
const MAX_RATE_DELTA = 0.1;
const MIN_RATE_DELTA = 0.015;
const HOLD_AHEAD = 0.25; // when this far ahead of the room, wait instead of slowing down
const MAX_HOLD = 3; // ahead by more than this: seek back instead of waiting
const SEEK_BEHIND = 1.0; // behind by more than this: seek instead of speeding up
const JUMP_AHEAD = 0.5; // how far ahead of the room a catch-up seek lands
const PAUSED_TOLERANCE = 0.002;
const STALL_GRACE_MS = 800;
const STATUS_EVERY_MS = 1000;

/**
 * Keeps the local <video> at the position the server dictates and reports
 * readiness back, so the server can start, pause and resume everyone together.
 */
export class SyncController {
  playback: Playback | null = null;
  engine: Engine | null = null;
  joined = false;
  /** Seconds that must be buffered at the room position to count as ready (set by the host). */
  readyAhead = 3;
  onAutoplayBlocked: () => void = () => {};

  private readonly timer: number;
  private startTimer: number | undefined;
  private startTimerSeq = -1;
  private starvingSince = 0;
  private lastHardSeek = 0;
  private correcting = false;
  private quietUntil = 0;
  private lastStatus = "";
  private lastStatusAt = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly socket: RoomSocket,
  ) {
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
  }

  destroy(): void {
    window.clearInterval(this.timer);
    window.clearTimeout(this.startTimer);
  }

  setPlayback(playback: Playback): void {
    this.playback = playback;
    this.tick();
  }

  /**
   * Switches the player's data source. With `quietMs`, a short stall while the
   * new source fills up is not reported, so swapping the host's view between
   * the original and the compressed stream does not pause everyone else.
   */
  setEngine(engine: Engine | null, quietMs = 0): void {
    this.engine = engine;
    this.lastStatus = "";
    this.lastHardSeek = 0;
    this.starvingSince = 0;
    this.quietUntil = performance.now() + quietMs;
    this.tick();
  }

  join(): void {
    this.joined = true;
    this.lastStatus = "";
    this.tick();
  }

  // ------------------------------------------------------------- commands

  requestPlay(): void {
    const engine = this.engine;
    const atEnd = engine && this.video.currentTime >= engine.duration - 0.5;
    this.socket.send(atEnd ? { type: "play", position: 0 } : { type: "play" });
  }

  requestPause(): void {
    if (!this.video.paused) this.video.pause();
    this.socket.send({ type: "pause", position: this.video.currentTime });
  }

  requestSeek(position: number): void {
    // Move locally right away so the seek feels instant; the server echoes it to everyone.
    this.video.currentTime = position;
    this.engine?.ensure(position);
    this.socket.send({ type: "seek", position });
  }

  /** Where the room is right now and whether it is playing. */
  roomState(): { position: number; playing: boolean } | null {
    const pb = this.playback;
    if (!pb) return null;
    const now = this.socket.serverNow();
    if (pb.paused || now < pb.updated_at) return { position: pb.position, playing: false };
    const end = this.engine?.duration ?? Infinity;
    return { position: Math.min(end, pb.position + (now - pb.updated_at)), playing: true };
  }

  get locallyBuffering(): boolean {
    const state = this.roomState();
    return Boolean(this.joined && state?.playing && this.video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA);
  }

  // ----------------------------------------------------------------- loop

  private tick(): void {
    const pb = this.playback;
    const engine = this.engine;
    const state = this.roomState();
    if (!pb || !engine || !state) return;

    if (!pb.paused && this.socket.serverNow() < pb.updated_at) this.scheduleStart(pb, engine);
    if (this.joined) this.steer(state.position, state.playing, engine);
    engine.ensure(this.joined ? this.video.currentTime : state.position);
    this.report(pb, state.position, state.playing, engine);
  }

  private steer(target: number, playing: boolean, engine: Engine): void {
    const video = this.video;
    if (!playing) {
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      // Paused means the very same frame for everyone, not just roughly the same place.
      const at = Math.min(engine.snap(target), Number.isFinite(video.duration) ? video.duration : Infinity);
      if (Math.abs(video.currentTime - at) > PAUSED_TOLERANCE && !video.seeking) video.currentTime = at;
      return;
    }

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

  /** Start exactly at the scheduled server time instead of on the next tick. */
  private scheduleStart(pb: Playback, engine: Engine): void {
    if (this.startTimerSeq === pb.seq) return;
    this.startTimerSeq = pb.seq;
    window.clearTimeout(this.startTimer);
    const delay = Math.max(0, (pb.updated_at - this.socket.serverNow()) * 1000);
    this.startTimer = window.setTimeout(() => {
      if (!this.joined || this.playback?.seq !== pb.seq || this.engine !== engine) return;
      const at = engine.snap(pb.position);
      if (Math.abs(this.video.currentTime - at) > 0.05) this.video.currentTime = at;
      this.play();
    }, delay);
  }

  private play(): void {
    this.video.play().catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        this.joined = false;
        this.onAutoplayBlocked();
      }
    });
  }

  private report(pb: Playback, target: number, playing: boolean, engine: Engine): void {
    const video = this.video;
    const atEnd = engine.duration - target < 1;
    const positioned = Math.abs(video.currentTime - engine.snap(target)) < 0.5;
    const ready = this.joined && positioned && (engine.bufferedAhead(target) >= this.readyAhead || atEnd);

    // Only a member that is roughly at the room position can be "stalled"; one
    // that just joined or is still seeking there is merely not ready yet.
    const nearTarget = Math.abs(video.currentTime - target) < 2;
    const now = performance.now();
    let stalled = false;
    if (
      this.joined &&
      playing &&
      nearTarget &&
      !atEnd &&
      now >= this.quietUntil &&
      video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
    ) {
      if (!this.starvingSince) this.starvingSince = now;
      stalled = now - this.starvingSince > STALL_GRACE_MS;
    } else {
      this.starvingSince = 0;
    }

    const status = { type: "status", seq: pb.seq, joined: this.joined, ready, stalled };
    const key = JSON.stringify(status);
    if (key !== this.lastStatus || now - this.lastStatusAt > STATUS_EVERY_MS) {
      this.lastStatus = key;
      this.lastStatusAt = now;
      this.socket.send({ ...status, position: video.currentTime });
    }
  }
}
