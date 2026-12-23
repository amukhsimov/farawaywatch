import { escapeHtml, formatTime } from "./format";
import { icon } from "./icons";

export interface PlayerHandlers {
  onTogglePlay(): void;
  onSeek(position: number): void;
  onJoin(): void;
  /** The host toggles between the local original and the stream viewers get. */
  onTogglePreview(): void;
}

export type Overlay =
  | { kind: "none" }
  | { kind: "join" }
  | { kind: "message"; text: string; spinner?: boolean; error?: boolean };

/**
 * A player that is not the page's own <video>: an embedded third-party frame.
 * The chrome reads the time from it and passes the volume on.
 */
export interface ExternalMedia {
  currentTime(): number;
  /** Loaded up to this movie time. */
  bufferedEnd(): number;
  setVolume(volume: number, muted: boolean): void;
}

const HIDE_CONTROLS_MS = 2500;
const VOLUME_KEY = "fw-volume";

/**
 * YouTube-style player chrome. Normally it lies over the page's own <video>.
 * For an embedded third-party player it is docked under the picture instead,
 * and nothing is drawn on top of that player.
 */
export class PlayerUI {
  readonly root: HTMLDivElement;
  readonly video: HTMLVideoElement;
  private readonly q: <T extends HTMLElement>(sel: string) => T;
  private duration = 0;
  private intentPlaying = false;
  private buffering = false;
  private uploaded: [number, number][] | null = null;
  private dragPosition: number | null = null;
  private currentOverlay: Overlay = { kind: "none" };
  private overlayKey = "";
  private external: ExternalMedia | null = null;
  private hideTimer: number | undefined;
  private frame = 0;
  private readonly cleanup: (() => void)[] = [];

  constructor(
    container: HTMLElement,
    private readonly handlers: PlayerHandlers,
  ) {
    const root = document.createElement("div");
    root.className = "player controls-visible";
    root.tabIndex = 0;
    root.innerHTML = `
      <div class="player-screen">
        <video class="player-video" playsinline preload="auto"></video>
        <div class="player-embed" data-ref="embed"></div>
        <div class="player-click" data-ref="click"></div>
        <div class="player-flash" data-ref="flash"></div>
        <div class="player-center" data-ref="center"></div>
        <div class="player-gradient"></div>
      </div>
      <div class="player-status" data-ref="status"></div>
      <div class="player-bottom">
        <div class="progress" data-ref="progress">
          <div class="progress-track">
            <div class="progress-layer" data-ref="uploaded"></div>
            <div class="progress-layer" data-ref="buffered"></div>
            <div class="progress-hover" data-ref="hover"></div>
            <div class="progress-played" data-ref="played"></div>
          </div>
          <div class="progress-thumb" data-ref="thumb"></div>
          <div class="progress-tooltip" data-ref="tooltip">0:00</div>
        </div>
        <div class="controls">
          <button class="ctrl" data-ref="play" title="Смотреть (k)">${icon("play")}</button>
          <div class="volume">
            <button class="ctrl" data-ref="mute" title="Без звука (m)">${icon("volumeUp")}</button>
            <input class="volume-slider" data-ref="volume" type="range" min="0" max="1" step="0.01" aria-label="Громкость" />
          </div>
          <div class="time" data-ref="time">0:00 / 0:00</div>
          <div class="spacer"></div>
          <button class="ctrl preview-toggle" data-ref="preview" hidden>${icon("eye")}<span data-ref="preview-label"></span></button>
          <button class="ctrl" data-ref="fullscreen" title="Во весь экран (f)">${icon("fullscreen")}</button>
        </div>
      </div>`;
    container.appendChild(root);
    this.root = root;
    this.q = <T extends HTMLElement>(sel: string) => root.querySelector(`[data-ref="${sel}"]`) as T;
    this.video = root.querySelector("video")!;

    const savedVolume = Number(localStorage.getItem(VOLUME_KEY) ?? "1");
    this.video.volume = Number.isFinite(savedVolume) ? Math.min(1, Math.max(0, savedVolume)) : 1;
    this.q<HTMLInputElement>("volume").value = String(this.video.volume);

    this.bind();
    const loop = () => {
      this.render();
      this.frame = requestAnimationFrame(loop);
    };
    this.frame = requestAnimationFrame(loop);
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    window.clearTimeout(this.hideTimer);
    for (const fn of this.cleanup) fn();
    this.root.remove();
  }

  // ---------------------------------------------------------------- state in

  setDuration(duration: number): void {
    this.duration = duration;
  }

  setIntentPlaying(playing: boolean): void {
    if (playing === this.intentPlaying) return;
    this.intentPlaying = playing;
    const button = this.q("play");
    button.innerHTML = icon(playing ? "pause" : "play");
    button.title = playing ? "Пауза (k)" : "Смотреть (k)";
    this.root.classList.toggle("is-playing", playing);
    this.showControls();
  }

  setBuffering(buffering: boolean): void {
    this.buffering = buffering;
  }

  /** Parts of the movie whose stream is on the server, as [start, end) fractions of the duration. */
  setUploaded(fractions: [number, number][] | null): void {
    this.uploaded = fractions;
  }

  /** Where an embedded player may put its frame. */
  get embedMount(): HTMLElement {
    return this.q("embed");
  }

  /** Docked layout for a source that plays in a third-party frame (controls under the picture). */
  setEmbedMode(on: boolean): void {
    this.root.classList.toggle("is-embed", on);
    if (on) this.root.classList.add("controls-visible");
  }

  /** Attaches the embedded player that currently occupies the screen, or detaches it. */
  setExternal(media: ExternalMedia | null): void {
    this.external = media;
    this.root.classList.toggle("embed-live", media !== null);
    media?.setVolume(this.video.volume, this.video.muted);
    this.setOverlay(this.currentOverlay); // messages move off the picture, or back onto it
  }

  setOverlay(overlay: Overlay): void {
    // With an embedded player on screen, messages go to the strip under it.
    const docked = this.external !== null;
    // Called often; re-rendering an unchanged overlay would swallow clicks on its button.
    const key = JSON.stringify([overlay, docked]);
    if (key === this.overlayKey) return;
    this.overlayKey = key;
    this.currentOverlay = overlay;
    const target = this.q(docked ? "status" : "center");
    this.q(docked ? "center" : "status").innerHTML = "";
    this.root.classList.toggle("has-overlay", overlay.kind !== "none");
    if (overlay.kind === "none") {
      target.innerHTML = !docked && this.buffering ? `<div class="spinner"></div>` : "";
    } else if (overlay.kind === "join") {
      target.innerHTML = `<button class="join-button">${icon("play")}<span>Присоединиться к просмотру</span></button>`;
      target.querySelector("button")!.addEventListener("click", (e) => {
        e.stopPropagation();
        this.handlers.onJoin();
      });
    } else {
      target.innerHTML = `<div class="overlay-message${overlay.error ? " is-error" : ""}">
        ${overlay.spinner ? `<div class="spinner"></div>` : ""}
        <div>${escapeHtml(overlay.text)}</div></div>`;
    }
  }

  /**
   * Shows the host's "as others see it" switch. `mode` is what is on screen now;
   * null hides the switch (viewers, or when there is nothing to switch between).
   */
  setPreviewToggle(mode: "original" | "preview" | null): void {
    const button = this.q("preview");
    button.hidden = mode === null;
    button.classList.toggle("is-on", mode === "preview");
    button.title =
      mode === "preview"
        ? "Сейчас: сжатый поток, как у зрителей. Нажмите, чтобы вернуться к оригиналу"
        : "Показать, как видят другие";
    this.q("preview-label").textContent = mode === "preview" ? "Как у зрителей" : "Как видят другие";
  }

  flash(kind: "play" | "pause"): void {
    const flash = this.q("flash");
    flash.innerHTML = icon(kind);
    flash.classList.remove("is-animating");
    void flash.offsetWidth; // restart the CSS animation
    flash.classList.add("is-animating");
  }

  // ------------------------------------------------------------------ events

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement | Document,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
  ): void {
    target.addEventListener(type, fn as EventListener);
    this.cleanup.push(() => target.removeEventListener(type, fn as EventListener));
  }

  private bind(): void {
    const video = this.video;
    const progress = this.q("progress");

    this.listen(this.q("play"), "click", () => this.togglePlay());
    this.listen(this.q("click"), "click", () => this.togglePlay());
    this.listen(this.q("click"), "dblclick", () => this.toggleFullscreen());
    this.listen(this.q("fullscreen"), "click", () => this.toggleFullscreen());
    this.listen(this.q("mute"), "click", () => this.toggleMute());
    this.listen(this.q<HTMLInputElement>("volume"), "input", (e) => {
      const value = Number((e.target as HTMLInputElement).value);
      video.volume = value;
      video.muted = value === 0;
    });
    this.listen(this.q("preview"), "click", () => this.handlers.onTogglePreview());
    // The hidden <video> keeps the volume setting also when an embedded player makes the sound.
    video.addEventListener("volumechange", () => {
      this.updateVolumeIcon();
      localStorage.setItem(VOLUME_KEY, String(video.volume));
      this.external?.setVolume(video.volume, video.muted);
    });
    // A click inside an embedded player moves keyboard focus into its frame; take it back,
    // otherwise the keyboard shortcuts stop working.
    const onBlur = () => {
      if (!this.external) return;
      window.setTimeout(() => {
        if (document.activeElement?.tagName === "IFRAME") this.root.focus({ preventScroll: true });
      }, 100);
    };
    window.addEventListener("blur", onBlur);
    this.cleanup.push(() => window.removeEventListener("blur", onBlur));
    this.updateVolumeIcon();

    // Show controls on activity; hide after a pause in mouse movement while playing.
    this.listen(this.root, "mousemove", () => this.showControls());
    this.listen(this.root, "mouseleave", () => this.scheduleHide(300));

    // Scrubbing on the progress bar.
    const positionAt = (clientX: number) => {
      const rect = progress.getBoundingClientRect();
      const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return fraction * this.duration;
    };
    this.listen(progress, "pointerdown", (e) => {
      if (!this.duration) return;
      progress.setPointerCapture(e.pointerId);
      this.dragPosition = positionAt(e.clientX);
      this.root.classList.add("is-scrubbing");
    });
    this.listen(progress, "pointermove", (e) => {
      const position = positionAt(e.clientX);
      const rect = progress.getBoundingClientRect();
      const tooltip = this.q("tooltip");
      tooltip.textContent = formatTime(position);
      const half = tooltip.offsetWidth / 2;
      const x = Math.min(rect.width - half, Math.max(half, e.clientX - rect.left));
      tooltip.style.left = `${x}px`;
      this.q("hover").style.width = `${(position / (this.duration || 1)) * 100}%`;
      if (this.dragPosition !== null) this.dragPosition = position;
    });
    this.listen(progress, "pointerup", (e) => {
      if (this.dragPosition === null) return;
      const position = positionAt(e.clientX);
      this.dragPosition = null;
      this.root.classList.remove("is-scrubbing");
      this.handlers.onSeek(position);
    });
    this.listen(progress, "pointercancel", () => {
      this.dragPosition = null;
      this.root.classList.remove("is-scrubbing");
    });

    this.listen(document, "fullscreenchange", () => {
      const full = document.fullscreenElement === this.root;
      this.q("fullscreen").innerHTML = icon(full ? "fullscreenExit" : "fullscreen");
      this.root.classList.toggle("is-fullscreen", full);
    });

    this.listen(document, "keydown", (e) => this.onKey(e));
    // Keep keyboard focus on the player, otherwise Space would also "click" the last pressed button.
    this.listen(this.root, "click", (e) => {
      if ((e.target as HTMLElement).closest("button")) this.root.focus({ preventScroll: true });
    });
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const video = this.video;
    const seekBy = (delta: number) => {
      if (!this.duration) return;
      this.handlers.onSeek(Math.min(this.duration, Math.max(0, this.now() + delta)));
      this.showControls();
    };
    switch (e.key) {
      case " ":
      case "k":
      case "л":
        this.togglePlay();
        break;
      case "ArrowLeft":
        seekBy(-5);
        break;
      case "ArrowRight":
        seekBy(5);
        break;
      case "j":
      case "о":
        seekBy(-10);
        break;
      case "l":
      case "д":
        seekBy(10);
        break;
      case "f":
      case "а":
        this.toggleFullscreen();
        break;
      case "m":
      case "ь":
        this.toggleMute();
        break;
      case "ArrowUp":
        video.volume = Math.min(1, video.volume + 0.05);
        video.muted = false;
        break;
      case "ArrowDown":
        video.volume = Math.max(0, video.volume - 0.05);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  private togglePlay(): void {
    if (this.currentOverlay.kind === "join") {
      this.handlers.onJoin();
      return;
    }
    this.flash(this.intentPlaying ? "pause" : "play");
    this.handlers.onTogglePlay();
  }

  private toggleMute(): void {
    const video = this.video;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 0.5;
    } else {
      video.muted = true;
    }
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void this.root.requestFullscreen();
  }

  private updateVolumeIcon(): void {
    const video = this.video;
    const muted = video.muted || video.volume === 0;
    this.q("mute").innerHTML = icon(muted ? "volumeOff" : video.volume < 0.5 ? "volumeDown" : "volumeUp");
    this.q<HTMLInputElement>("volume").value = String(muted ? 0 : video.volume);
  }

  private showControls(): void {
    this.root.classList.add("controls-visible");
    this.scheduleHide(HIDE_CONTROLS_MS);
  }

  private scheduleHide(delay: number): void {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      if (this.intentPlaying && this.dragPosition === null && !this.root.classList.contains("is-embed")) {
        this.root.classList.remove("controls-visible");
      }
    }, delay);
  }

  // ------------------------------------------------------------------ render

  private now(): number {
    return this.external ? this.external.currentTime() : this.video.currentTime;
  }

  private render(): void {
    const duration = this.duration;
    const position = this.now();
    const current = this.dragPosition ?? position;
    const fraction = duration ? Math.min(1, current / duration) : 0;
    this.q("played").style.width = `${fraction * 100}%`;
    this.q("thumb").style.left = `${fraction * 100}%`;
    this.q("time").textContent = `${formatTime(current)} / ${formatTime(duration)}`;

    const buffered: [number, number][] = [];
    if (this.external) {
      const end = this.external.bufferedEnd();
      if (duration && end > position) buffered.push([position / duration, Math.min(1, end / duration)]);
    } else {
      const ranges = this.video.buffered;
      for (let i = 0; i < ranges.length && duration; i++) {
        buffered.push([ranges.start(i) / duration, ranges.end(i) / duration]);
      }
    }
    this.renderRanges(this.q("buffered"), buffered, "progress-buffered");
    this.renderRanges(this.q("uploaded"), this.uploaded ?? [], "progress-uploaded");

    if (this.currentOverlay.kind === "none" && !this.external) {
      const center = this.q("center");
      const hasSpinner = center.firstElementChild?.classList.contains("spinner") ?? false;
      if (this.buffering !== hasSpinner) center.innerHTML = this.buffering ? `<div class="spinner"></div>` : "";
    }
  }

  private renderRanges(layer: HTMLElement, ranges: [number, number][], className: string): void {
    while (layer.children.length < ranges.length) {
      const div = document.createElement("div");
      div.className = className;
      layer.appendChild(div);
    }
    while (layer.children.length > ranges.length) layer.lastElementChild!.remove();
    ranges.forEach(([start, end], i) => {
      const div = layer.children[i] as HTMLElement;
      div.style.left = `${start * 100}%`;
      div.style.width = `${Math.max(0, end - start) * 100}%`;
    });
  }
}
