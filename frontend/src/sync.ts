import type { Playback } from "./api";
import type { StreamEngine } from "./engine";
import type { RoomSocket } from "./socket";

const TICK_MS = 250;
const READY_AHEAD = 3; // seconds buffered at the room position to count as ready
const HARD_SEEK = 1.0; // drift (s) corrected by seeking
const SOFT_DRIFT = 0.04; // drift (s) corrected by playbackRate
const MAX_RATE_DELTA = 0.05;
const STALL_GRACE_MS = 800;
const STATUS_EVERY_MS = 1000;

/**
 * Keeps the local <video> at the position the server dictates and reports
 * readiness back, so the server can start, pause and resume everyone together.
 */
export class SyncController {
  playback: Playback | null = null;
  engine: StreamEngine | null = null;
  joined = false;
  onAutoplayBlocked: () => void = () => {};

  private readonly timer: number;
  private startTimer: number | undefined;
  private startTimerSeq = -1;
  private starvingSince = 0;
  private lastHardSeek = 0;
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

  setEngine(engine: StreamEngine | null): void {
    this.engine = engine;
    this.lastStatus = "";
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
    const engine = this.engine;
    if (!pb || !engine) return null;
    const now = this.socket.serverNow();
    if (pb.paused || now < pb.updated_at) return { position: pb.position, playing: false };
    return { position: Math.min(engine.duration, pb.position + (now - pb.updated_at)), playing: true };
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

    if (!pb.paused && this.socket.serverNow() < pb.updated_at) this.scheduleStart(pb);
    if (this.joined) this.steer(state.position, state.playing);
    engine.ensure(this.joined ? this.video.currentTime : state.position);
    this.report(pb, state.position, state.playing, engine);
  }

  private steer(target: number, playing: boolean): void {
    const video = this.video;
    if (!playing) {
      if (!video.paused) video.pause();
      video.playbackRate = 1;
      if (Math.abs(video.currentTime - target) > 0.15 && !video.seeking) video.currentTime = target;
      return;
    }
    const drift = video.currentTime - target;
    if (Math.abs(drift) > HARD_SEEK) {
      const now = performance.now();
      if (!video.seeking && now - this.lastHardSeek > 2000) {
        this.lastHardSeek = now;
        video.currentTime = target;
      }
      video.playbackRate = 1;
    } else if (Math.abs(drift) > SOFT_DRIFT) {
      // Ahead of the room -> slightly slower, behind -> slightly faster.
      video.playbackRate = 1 - Math.max(-MAX_RATE_DELTA, Math.min(MAX_RATE_DELTA, drift * 0.5));
    } else {
      video.playbackRate = 1;
    }
    if (video.paused && !video.seeking) this.play();
  }

  /** Start exactly at the scheduled server time instead of on the next tick. */
  private scheduleStart(pb: Playback): void {
    if (this.startTimerSeq === pb.seq) return;
    this.startTimerSeq = pb.seq;
    window.clearTimeout(this.startTimer);
    const delay = Math.max(0, (pb.updated_at - this.socket.serverNow()) * 1000);
    this.startTimer = window.setTimeout(() => {
      if (!this.joined || this.playback?.seq !== pb.seq) return;
      if (Math.abs(this.video.currentTime - pb.position) > 0.15) this.video.currentTime = pb.position;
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

  private report(pb: Playback, target: number, playing: boolean, engine: StreamEngine): void {
    const video = this.video;
    const atEnd = engine.duration - target < 1;
    const positioned = Math.abs(video.currentTime - target) < 0.5;
    const ready = this.joined && positioned && (engine.bufferedAhead(target) >= READY_AHEAD || atEnd);

    // Only a member that is roughly at the room position can be "stalled"; one
    // that just joined or is still seeking there is merely not ready yet.
    const nearTarget = Math.abs(video.currentTime - target) < 2;
    let stalled = false;
    if (this.joined && playing && nearTarget && !atEnd && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      if (!this.starvingSince) this.starvingSince = performance.now();
      stalled = performance.now() - this.starvingSince > STALL_GRACE_MS;
    } else {
      this.starvingSince = 0;
    }

    const status = { type: "status", seq: pb.seq, joined: this.joined, ready, stalled };
    const key = JSON.stringify(status);
    const now = performance.now();
    if (key !== this.lastStatus || now - this.lastStatusAt > STATUS_EVERY_MS) {
      this.lastStatus = key;
      this.lastStatusAt = now;
      this.socket.send({ ...status, position: video.currentTime });
    }
  }
}
