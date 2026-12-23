import type { Playback } from "./api";
import type { PlaybackDriver } from "./driver";
import type { RoomSocket } from "./socket";

const TICK_MS = 250;
const STALL_GRACE_MS = 800;
const STATUS_EVERY_MS = 1000;

/**
 * Keeps the local player at the position the server dictates and reports
 * readiness back, so the server can start, pause and resume everyone together.
 * How the player is actually moved is up to its driver.
 */
export class SyncController {
  playback: Playback | null = null;
  driver: PlaybackDriver | null = null;
  joined = false;
  /** Seconds that must be buffered at the room position to count as ready (set by the host). */
  readyAhead = 3;
  onAutoplayBlocked: () => void = () => {};

  private readonly timer: number;
  private startTimer: number | undefined;
  private startTimerSeq = -1;
  private starvingSince = 0;
  private quietUntil = 0;
  private lastStatus = "";
  private lastStatusAt = 0;

  constructor(private readonly socket: RoomSocket) {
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
   * Switches the player. With `quietMs`, a short stall while the new one fills
   * up is not reported, so swapping the host's view between the original and
   * the compressed stream does not pause everyone else.
   */
  setDriver(driver: PlaybackDriver | null, quietMs = 0): void {
    this.driver = driver;
    if (driver) {
      driver.onAutoplayBlocked = () => {
        this.joined = false;
        this.onAutoplayBlocked();
      };
    }
    this.lastStatus = "";
    this.starvingSince = 0;
    this.quietUntil = performance.now() + quietMs;
    this.tick();
  }

  join(): void {
    this.joined = true;
    this.lastStatus = "";
    this.tick();
  }

  /** Stop taking part in playback (this member's player cannot play the video). */
  leave(): void {
    this.joined = false;
    this.lastStatus = "";
    this.tick();
  }

  // ------------------------------------------------------------- commands

  requestPlay(): void {
    const driver = this.driver;
    const atEnd = driver !== null && driver.duration > 0 && driver.position() >= driver.duration - 0.5;
    this.socket.send(atEnd ? { type: "play", position: 0 } : { type: "play" });
  }

  requestPause(): void {
    const driver = this.driver;
    driver?.pauseLocal();
    this.socket.send(driver ? { type: "pause", position: driver.position() } : { type: "pause" });
  }

  requestSeek(position: number): void {
    // Move locally right away so the seek feels instant; the server echoes it to everyone.
    this.driver?.seekLocal(position);
    this.socket.send({ type: "seek", position });
  }

  /** Where the room is right now and whether it is playing. */
  roomState(): { position: number; playing: boolean } | null {
    const pb = this.playback;
    if (!pb) return null;
    const now = this.socket.serverNow();
    if (pb.paused || now < pb.updated_at) return { position: pb.position, playing: false };
    const end = this.driver?.duration || Infinity;
    return { position: Math.min(end, pb.position + (now - pb.updated_at)), playing: true };
  }

  get locallyBuffering(): boolean {
    const state = this.roomState();
    return Boolean(this.joined && state?.playing && this.driver?.starving());
  }

  // ----------------------------------------------------------------- loop

  private tick(): void {
    const pb = this.playback;
    const driver = this.driver;
    const state = this.roomState();
    if (!pb || !driver || !state) return;

    if (!pb.paused && this.socket.serverNow() < pb.updated_at) this.scheduleStart(pb, driver);
    if (this.joined) driver.steer(state.position, state.playing);
    driver.prepare(this.joined ? driver.position() : state.position);
    this.report(pb, state.position, state.playing, driver);
  }

  /** Start exactly at the scheduled server time instead of on the next tick. */
  private scheduleStart(pb: Playback, driver: PlaybackDriver): void {
    if (this.startTimerSeq === pb.seq) return;
    this.startTimerSeq = pb.seq;
    window.clearTimeout(this.startTimer);
    const delay = Math.max(0, (pb.updated_at - this.socket.serverNow()) * 1000);
    this.startTimer = window.setTimeout(() => {
      if (!this.joined || this.playback?.seq !== pb.seq || this.driver !== driver) return;
      driver.startAt(pb.position);
    }, delay);
  }

  private report(pb: Playback, target: number, playing: boolean, driver: PlaybackDriver): void {
    const position = driver.position();
    const atEnd = (driver.duration || Infinity) - target < 1;
    const ready = this.joined && driver.ready(target, this.readyAhead);

    // Only a member that is roughly at the room position can be "stalled"; one
    // that just joined or is still seeking there is merely not ready yet.
    const nearTarget = Math.abs(position - target) < 2;
    const now = performance.now();
    let stalled = false;
    if (this.joined && playing && nearTarget && !atEnd && now >= this.quietUntil && driver.starving()) {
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
      this.socket.send({ ...status, position });
    }
  }
}
