import type { PlaybackDriver } from "./driver";

// The parts of the YouTube IFrame Player API this module uses.
// https://developers.google.com/youtube/iframe_api_reference
interface YTPlayer {
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  mute(): void;
  unMute(): void;
  setVolume(volume: number): void;
  setPlaybackRate(rate: number): void;
  getAvailablePlaybackRates(): number[];
  getPlayerState(): number;
  getCurrentTime(): number;
  getDuration(): number;
  getVideoLoadedFraction(): number;
  destroy(): void;
}

interface YTNamespace {
  Player: new (
    element: HTMLElement,
    options: {
      width: string;
      height: string;
      videoId: string;
      playerVars: Record<string, string | number>;
      events: {
        onReady(): void;
        onStateChange(event: { data: number }): void;
        onError(event: { data: number }): void;
        onAutoplayBlocked(): void;
      };
    },
  ) => YTPlayer;
}

const ENDED = 0;
const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;

/** One click on the picture is reported once, even if several signs of it arrive. */
const TOGGLE_ONCE_MS = 1000;
/** How long a command is given to take effect before it is repeated. */
const RETRY_MS = 350;
/** A paused player is put back when it is further than this from the room position. */
const PAUSED_TOLERANCE = 0.05;
/** While playing: further than this from the room, seek; closer, change speed for a moment. */
const SEEK_DRIFT = 1.0;
const BURST_DRIFT = 0.04;
const MAX_BURST_MS = 4000;
/** A catch-up seek lands this far ahead: the player needs a moment to resume. */
const JUMP_AHEAD = 0.3;
/** A paused player loads only two or three seconds ahead, so more cannot be asked for. */
const READY_AHEAD = 1;
/** Standing at the position this long counts as ready even if the loaded amount stays unknown. */
const READY_SETTLE_MS = 1500;
/** The player is kept silent while it is started once to load the video, but no longer than this. */
const PRIME_SILENCE_MS = 1500;
const POLL_MS = 200;
/** "Playing" with the time standing still for this long means the player is stuck (an ad, most likely). */
const STUCK_MS = 500;

let apiPromise: Promise<YTNamespace> | null = null;

/** Loads the player script from YouTube once per page. */
function loadApi(): Promise<YTNamespace> {
  apiPromise ??= new Promise<YTNamespace>((resolve, reject) => {
    const scope = window as unknown as { YT?: YTNamespace; onYouTubeIframeAPIReady?: () => void };
    if (scope.YT?.Player) {
      resolve(scope.YT);
      return;
    }
    const previous = scope.onYouTubeIframeAPIReady;
    scope.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve(scope.YT!);
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => {
      apiPromise = null;
      script.remove();
      reject(new Error("Не удалось загрузить плеер YouTube. Проверьте, что youtube.com открывается в этой сети"));
    };
    document.head.appendChild(script);
  });
  return apiPromise;
}

/** Extracts the video id from a YouTube link (or accepts a bare id). */
export function parseYouTubeId(input: string): string | null {
  const text = input.trim();
  const id = /^[A-Za-z0-9_-]{11}$/;
  if (id.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
  let candidate: string | null = null;
  if (host === "youtu.be") {
    candidate = url.pathname.split("/")[1] ?? null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const [, first, second] = url.pathname.split("/");
    if (first === "watch") candidate = url.searchParams.get("v");
    else if (first === "embed" || first === "shorts" || first === "live" || first === "v") candidate = second ?? null;
  }
  return candidate && id.test(candidate) ? candidate : null;
}

function errorText(code: number): string {
  switch (code) {
    case 2:
      return "YouTube не принял ссылку на это видео";
    case 5:
      return "Плеер YouTube не смог воспроизвести это видео";
    case 100:
      return "Видео не найдено: оно удалено или закрыто";
    case 101:
    case 150:
      return "Это видео нельзя смотреть вне YouTube: так решил автор, либо оно с ограничением по возрасту или региону";
    default:
      return `Плеер YouTube сообщил об ошибке ${code}`;
  }
}

/**
 * An embedded YouTube player steered to the room position. The video comes to
 * every viewer straight from YouTube; nothing passes through our server.
 *
 * The player has no fine speed control, so drift is corrected by a short
 * period at the next speed step (0.75x / 1.25x) or, when large, by a seek.
 */
export class YouTubeDriver implements PlaybackDriver {
  onAutoplayBlocked: () => void = () => {};
  /** The viewer clicked the video itself, inside the YouTube frame. */
  onUserToggle: (play: boolean) => void = () => {};
  /** The player learned (or refined) the length of the video. */
  onDuration: (seconds: number) => void = () => {};
  /** The video cannot be played here. */
  onError: (message: string) => void = () => {};

  private player: YTPlayer | null = null;
  private phase: "loading" | "priming" | "ready" | "blocked" | "failed" = "loading";
  private destroyed = false;
  private length = 0;
  private wantPlaying = false;
  private lastCommandAt = 0;
  /**
   * Whether the player has been seen paused since we last made it play, and
   * playing since we last paused it. A change after that is not our doing:
   * the viewer clicked the picture inside the YouTube frame.
   */
  private sawPaused = false;
  private sawPlaying = false;
  private lastUserToggleAt = 0;
  private pendingSeek: { target: number; at: number } | null = null;
  private lastSeekAt = 0;
  private burstTimer: number | undefined;
  private bursting = false;
  private lastBurstEnd = 0;
  private settledSince = 0;
  /** Where the player was last sent; a paused player is positioned once per pause. */
  private pausedAt: number | null = null;
  /** After the viewer's own click on the video: leave the player alone until the room follows. */
  private holdUntil = 0;
  private lastTime = 0;
  private lastMoveAt = 0;
  /** Since when the player has been unable to play although it should. */
  private stuckSince = 0;
  /**
   * The room paused because this player got stuck. It is left trying (pausing
   * would also freeze an ad, which then never ends) until the video moves again.
   */
  private recovering: { from: number } | null = null;
  private primeStartedAt = 0;
  private silenced = false;
  private volume = 1;
  private muted = false;
  private readonly pollTimer: number;

  constructor(
    private readonly mount: HTMLElement,
    videoId: string,
  ) {
    // The API replaces this element with the player's frame.
    const slot = document.createElement("div");
    mount.replaceChildren(slot);
    this.pollTimer = window.setInterval(() => this.poll(), POLL_MS);
    loadApi().then(
      (api) => {
        if (this.destroyed) return;
        const player = new api.Player(slot, {
          width: "100%",
          height: "100%",
          videoId,
          playerVars: {
            controls: 0, // the room's own panel under the video is used instead
            disablekb: 1,
            fs: 0,
            rel: 0,
            playsinline: 1,
            iv_load_policy: 3,
            origin: location.origin,
          },
          events: {
            onReady: () => {
              if (this.destroyed) return;
              this.player = player;
              this.updateDuration();
              this.prime();
            },
            onStateChange: (event) => this.onStateChange(event.data),
            onError: (event) => this.fail(errorText(event.data)),
            onAutoplayBlocked: () => {
              if (this.destroyed || this.phase === "failed") return;
              this.phase = "blocked";
              this.silence(false);
              this.onAutoplayBlocked();
            },
          },
        });
      },
      (err: unknown) => this.fail(err instanceof Error ? err.message : String(err)),
    );
  }

  destroy(): void {
    this.destroyed = true;
    window.clearInterval(this.pollTimer);
    window.clearTimeout(this.burstTimer);
    try {
      this.player?.destroy();
    } catch {
      /* the frame is already gone */
    }
    this.player = null;
    this.mount.replaceChildren();
  }

  // ------------------------------------------------------------ for the UI

  currentTime(): number {
    return this.position();
  }

  /** Loaded up to this movie time, for the progress bar. */
  bufferedEnd(): number {
    const player = this.player;
    return player && this.phase === "ready" ? player.getVideoLoadedFraction() * this.length : 0;
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = volume;
    this.muted = muted;
    this.applyVolume();
  }

  // ------------------------------------------------------- PlaybackDriver

  get duration(): number {
    return this.length;
  }

  position(): number {
    const player = this.player;
    if (!player || this.phase !== "ready") return this.pendingSeek?.target ?? 0;
    const time = player.getCurrentTime() || 0;
    const now = performance.now();
    // Only ordinary forward motion counts as playing; a jump is a seek.
    if (time > this.lastTime && time - this.lastTime < 1) this.lastMoveAt = now;
    this.lastTime = time;
    // The player answers with the old position for a moment after a seek.
    const pending = this.pendingSeek;
    if (pending) {
      if (Math.abs(time - pending.target) < 1.5 || now - pending.at > 3000) this.pendingSeek = null;
      else return pending.target;
    }
    return time;
  }

  starving(): boolean {
    const player = this.player;
    if (this.phase === "failed") return false;
    if (!player || this.phase !== "ready") return true;
    if (!this.wantPlaying) return false;
    const state = player.getPlayerState();
    if (state === ENDED) return false;
    // "Playing" without the time moving happens while an ad is shown.
    return state !== PLAYING || performance.now() - this.lastMoveAt > STUCK_MS;
  }

  ready(target: number, _readyAhead: number): boolean {
    const player = this.player;
    if (!player || this.phase !== "ready" || this.recovering) return false;
    const position = this.position();
    const state = player.getPlayerState();
    const standing = state === PAUSED || state === PLAYING || state === ENDED;
    if (this.pendingSeek || !standing || Math.abs(position - target) > 0.5) {
      this.settledSince = 0;
      return false;
    }
    if (this.length - target < 1) return true;
    if (player.getVideoLoadedFraction() * this.length - target >= READY_AHEAD) return true;
    const now = performance.now();
    this.settledSince ||= now;
    return now - this.settledSince > READY_SETTLE_MS;
  }

  prepare(): void {
    /* YouTube loads the video by itself */
  }

  steer(target: number, playing: boolean): void {
    const player = this.player;
    if (!player) return;
    if (this.phase === "blocked") {
      this.prime(); // the viewer has clicked "join" by now
      return;
    }
    if (this.phase !== "ready") return;
    const now = performance.now();
    const state = player.getPlayerState();
    const position = this.position();
    const sinceCommand = now - this.lastCommandAt;
    this.observe(state);

    if (!playing) {
      this.endBurst();
      if (this.wantPlaying) {
        this.wantPlaying = false;
        if (this.stuckSince && now - this.stuckSince > 2 * RETRY_MS) this.recovering = { from: position };
        else this.pause();
        this.stuckSince = 0;
      }
      if (this.recovering) {
        // Wait for the video itself to run again, then stop it and line up with the room.
        if (state !== PLAYING || position - this.recovering.from < 0.3) return;
        this.recovering = null;
        this.pause();
      } else if (state === PLAYING || state === BUFFERING) {
        if (this.sawPaused) this.userToggled(true);
        else if (sinceCommand > RETRY_MS) this.pause(); // not paused yet, or our seek from the end made it play
      }
      // Everyone stops at exactly the same place: the first positioning after a pause is
      // unconditional, later ones only if the player has moved away.
      const at = Math.min(target, this.length || target);
      const atEnd = state === ENDED && at >= this.length - 0.5; // seeking there would restart playback
      const off = this.pausedAt !== at || Math.abs(position - at) > PAUSED_TOLERANCE;
      // A seek that reaches the player before its pause has taken effect would restart playback.
      const still = state === PAUSED || state === ENDED;
      if (still && off && !atEnd && !this.pendingSeek && now - this.lastSeekAt > 300) this.seek(at);
      return;
    }

    this.pausedAt = null;
    this.recovering = null;
    if (state === ENDED || target >= this.length - 0.05 || now < this.holdUntil) return;
    if (!this.starving()) this.stuckSince = 0;
    else if (this.wantPlaying) this.stuckSince ||= now;
    if (!this.wantPlaying) {
      this.wantPlaying = true;
      this.play();
    } else if (state === PAUSED && sinceCommand > 4 * RETRY_MS) {
      this.play(); // a start that did not take
    }

    const drift = position - target;
    if (Math.abs(drift) > SEEK_DRIFT) {
      if (!this.pendingSeek && now - this.lastSeekAt > 2500) {
        this.endBurst();
        this.seek(Math.min(target + JUMP_AHEAD, Math.max(target, this.length - 0.2)));
      }
    } else if (
      Math.abs(drift) > BURST_DRIFT &&
      !this.bursting &&
      !this.pendingSeek &&
      state === PLAYING &&
      now - this.lastBurstEnd > 500 &&
      now - this.lastSeekAt > 1000
    ) {
      this.burst(drift);
    }
  }

  startAt(position: number): void {
    const player = this.player;
    if (!player || this.phase !== "ready") return;
    if (Math.abs(this.position() - position) > 0.3 && !this.pendingSeek) this.seek(position);
    this.wantPlaying = true;
    this.play();
  }

  pauseLocal(): void {
    const player = this.player;
    if (!player || this.phase !== "ready") return;
    this.endBurst();
    this.wantPlaying = false;
    this.stuckSince = 0;
    this.pause();
  }

  seekLocal(position: number): void {
    if (this.player && this.phase === "ready") this.seek(position);
  }

  // -------------------------------------------------------------- internals

  // Every command to the player goes through these three: they note what the command
  // will cause, so that a change we did not cause can be recognised as the viewer's click.

  private play(): void {
    this.lastCommandAt = performance.now();
    this.sawPaused = false;
    this.player?.playVideo();
  }

  private pause(): void {
    this.lastCommandAt = performance.now();
    this.sawPlaying = false;
    this.sawPaused = false;
    this.player?.pauseVideo();
  }

  private seek(position: number): void {
    const player = this.player;
    if (!player) return;
    const now = performance.now();
    this.pendingSeek = { target: position, at: now };
    this.pausedAt = position;
    this.lastSeekAt = this.lastCommandAt = now;
    this.settledSince = 0;
    // Unless the player is paused, a seek also starts playback.
    if (player.getPlayerState() !== PAUSED) this.sawPaused = false;
    player.seekTo(position, true);
  }

  private observe(state: number): void {
    if (state === PAUSED) this.sawPaused = true;
    else if (state === PLAYING) this.sawPlaying = true;
  }

  /** The viewer clicked the picture inside the YouTube frame: the same as our play button. */
  private userToggled(play: boolean): void {
    const now = performance.now();
    if (now - this.lastUserToggleAt < TOGGLE_ONCE_MS) return;
    this.lastUserToggleAt = now;
    if (play) {
      this.pause(); // everyone starts together, on the server's signal
    } else {
      this.wantPlaying = false;
      this.holdUntil = now + TOGGLE_ONCE_MS; // stay paused until the room follows
      this.endBurst();
    }
    this.onUserToggle(play);
  }

  /**
   * A freshly created player has loaded nothing and cannot be positioned. It is
   * started once and paused as soon as the video runs; from then on it obeys.
   */
  private prime(): void {
    const player = this.player;
    if (!player || this.phase === "failed") return;
    this.phase = "priming";
    this.primeStartedAt = performance.now();
    this.silence(true); // otherwise the first moment of the video would be heard from its start
    this.play();
  }

  private onStateChange(state: number): void {
    if (!this.player || this.destroyed) return;
    if (this.phase === "priming") {
      if (state === PLAYING) {
        this.phase = "ready";
        this.wantPlaying = false;
        this.lastMoveAt = performance.now();
        this.pause();
        this.silence(false);
        this.updateDuration();
      }
      return;
    }
    if (this.phase !== "ready" || this.recovering) return;
    const wasPaused = this.sawPaused;
    const wasPlaying = this.sawPlaying;
    this.observe(state);
    if (state === PAUSED && this.wantPlaying && wasPlaying) this.userToggled(false);
    else if ((state === PLAYING || state === BUFFERING) && !this.wantPlaying && wasPaused) this.userToggled(true);
  }

  private poll(): void {
    if (this.destroyed || !this.player) return;
    this.updateDuration();
    // Starting takes long only when an ad is shown first; it must not stay silenced.
    if (this.silenced && this.phase === "priming" && performance.now() - this.primeStartedAt > PRIME_SILENCE_MS) {
      this.silence(false);
    }
  }

  private updateDuration(): void {
    const duration = this.player?.getDuration() ?? 0;
    if (duration > 0 && Math.abs(duration - this.length) > 0.01) {
      this.length = duration;
      this.onDuration(duration);
    }
  }

  /** Runs at the neighbouring speed step just long enough to remove `drift`. */
  private burst(drift: number): void {
    const player = this.player;
    if (!player) return;
    const rates = player.getAvailablePlaybackRates();
    const rate =
      drift > 0
        ? Math.max(...rates.filter((r) => r < 1 && r >= 0.5), 0)
        : Math.min(...rates.filter((r) => r > 1 && r <= 1.5), Infinity);
    if (rate === 0 || rate === Infinity) return; // this video has a single speed
    this.bursting = true;
    player.setPlaybackRate(rate);
    const ms = Math.min(MAX_BURST_MS, (Math.abs(drift) / Math.abs(1 - rate)) * 1000);
    this.burstTimer = window.setTimeout(() => this.endBurst(), ms);
  }

  private endBurst(): void {
    if (!this.bursting) return;
    window.clearTimeout(this.burstTimer);
    this.bursting = false;
    this.lastBurstEnd = performance.now();
    this.player?.setPlaybackRate(1);
  }

  private silence(on: boolean): void {
    this.silenced = on;
    this.applyVolume();
  }

  private applyVolume(): void {
    const player = this.player;
    if (!player) return;
    if (this.silenced || this.muted) {
      player.mute();
    } else {
      player.unMute();
      player.setVolume(Math.round(this.volume * 100));
    }
  }

  private fail(message: string): void {
    if (this.destroyed || this.phase === "failed") return;
    this.phase = "failed";
    this.endBurst();
    this.onError(message);
  }
}
