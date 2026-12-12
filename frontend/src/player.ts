import type { AudioTrack } from "./api";
import { escapeHtml, formatTime } from "./format";
import { icon } from "./icons";

export interface PlayerHandlers {
  onTogglePlay(): void;
  onSeek(position: number): void;
  onJoin(): void;
  onAudioTrack(index: number): void;
}

export type Overlay =
  | { kind: "none" }
  | { kind: "join" }
  | { kind: "message"; text: string; spinner?: boolean; error?: boolean };

const HIDE_CONTROLS_MS = 2500;
const VOLUME_KEY = "fw-volume";

/** YouTube-style player chrome around a <video> element. Playback decisions live elsewhere. */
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
      <video class="player-video" playsinline preload="auto"></video>
      <div class="player-click" data-ref="click"></div>
      <div class="player-flash" data-ref="flash"></div>
      <div class="player-center" data-ref="center"></div>
      <div class="player-gradient"></div>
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
          <div class="settings">
            <button class="ctrl" data-ref="settings" title="Звуковая дорожка">${icon("settings")}</button>
            <div class="settings-menu" data-ref="menu" hidden></div>
          </div>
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

  /** Parts of the file already on the server, as [start, end) fractions of the duration. */
  setUploaded(fractions: [number, number][] | null): void {
    this.uploaded = fractions;
  }

  setOverlay(overlay: Overlay): void {
    // Called often; re-rendering an unchanged overlay would swallow clicks on its button.
    if (JSON.stringify(overlay) === JSON.stringify(this.currentOverlay)) return;
    const center = this.q("center");
    this.root.classList.toggle("has-overlay", overlay.kind !== "none");
    if (overlay.kind === "none") {
      center.innerHTML = this.buffering ? `<div class="spinner"></div>` : "";
    } else if (overlay.kind === "join") {
      center.innerHTML = `<button class="join-button">${icon("play")}<span>Присоединиться к просмотру</span></button>`;
      center.querySelector("button")!.addEventListener("click", (e) => {
        e.stopPropagation();
        this.handlers.onJoin();
      });
    } else {
      center.innerHTML = `<div class="overlay-message${overlay.error ? " is-error" : ""}">
        ${overlay.spinner ? `<div class="spinner"></div>` : ""}
        <div>${escapeHtml(overlay.text)}</div></div>`;
    }
    this.currentOverlay = overlay;
  }

  setAudioTracks(tracks: AudioTrack[], current: number | null): void {
    const menu = this.q("menu");
    const settings = this.q("settings");
    settings.style.display = tracks.length > 1 ? "" : "none";
    menu.innerHTML =
      `<div class="menu-title">Звуковая дорожка</div>` +
      tracks
        .map((t, i) => {
          const label = [t.title, t.language?.toUpperCase()].filter(Boolean).join(" · ") || `Дорожка ${i + 1}`;
          const details = `${t.codec}${t.channels ? ` ${t.channels}ch` : ""}`;
          return `<button class="menu-item${t.index === current ? " is-active" : ""}" data-index="${t.index}">
            <span class="menu-check">${t.index === current ? icon("check") : ""}</span>
            <span>${escapeHtml(label)}</span><span class="menu-details">${escapeHtml(details)}</span></button>`;
        })
        .join("");
    menu.querySelectorAll<HTMLButtonElement>(".menu-item").forEach((item) =>
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        menu.hidden = true;
        this.handlers.onAudioTrack(Number(item.dataset.index));
      }),
    );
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
    this.listen(this.q("settings"), "click", (e) => {
      e.stopPropagation();
      const menu = this.q("menu");
      menu.hidden = !menu.hidden;
    });
    this.listen(document, "click", () => {
      this.q("menu").hidden = true;
    });
    video.addEventListener("volumechange", () => {
      this.updateVolumeIcon();
      localStorage.setItem(VOLUME_KEY, String(video.volume));
    });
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
      this.handlers.onSeek(Math.min(this.duration, Math.max(0, video.currentTime + delta)));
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
      const menuOpen = !this.q("menu").hidden;
      if (this.intentPlaying && this.dragPosition === null && !menuOpen) {
        this.root.classList.remove("controls-visible");
      }
    }, delay);
  }

  // ------------------------------------------------------------------ render

  private render(): void {
    const duration = this.duration;
    const current = this.dragPosition ?? this.video.currentTime;
    const fraction = duration ? Math.min(1, current / duration) : 0;
    this.q("played").style.width = `${fraction * 100}%`;
    this.q("thumb").style.left = `${fraction * 100}%`;
    this.q("time").textContent = `${formatTime(current)} / ${formatTime(duration)}`;

    const ranges = this.video.buffered;
    const buffered: [number, number][] = [];
    for (let i = 0; i < ranges.length && duration; i++) {
      buffered.push([ranges.start(i) / duration, ranges.end(i) / duration]);
    }
    this.renderRanges(this.q("buffered"), buffered, "progress-buffered");
    this.renderRanges(this.q("uploaded"), this.uploaded ?? [], "progress-uploaded");

    if (this.currentOverlay.kind === "none") {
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
