import { api, ApiError, type MemberPublic, type Playback, type RoomSnapshot, type YouTubePublic } from "./api";
import { MseDriver } from "./driver";
import { Engine } from "./engine";
import { escapeHtml, formatBytes, formatTime } from "./format";
import { HostController } from "./host";
import { icon } from "./icons";
import { PlayerUI, type Overlay } from "./player";
import { RoomSocket, type ServerMessage } from "./socket";
import { RemoteSource, type FragSource, type RunPublic } from "./sources";
import { SyncController } from "./sync";
import type { AudioTrackInfo } from "./types";
import { parseYouTubeId, YouTubeDriver } from "./youtube";

const NAME_KEY = "fw-name";
const PREFS_KEY = "fw-host-prefs";
const hostKey = (mediaId: string) => `fw-host-${mediaId}`;

/** Seconds a viewer (or the host's preview) buffers ahead; this is what makes short seeks instant. */
const STREAM_AHEAD = 120;
/** Seconds of the original the host reads ahead from disk. */
const ORIGINAL_AHEAD = 20;
/** After swapping the host's view, a short stall is not reported to the room. */
const SWAP_QUIET_MS = 4000;
/** A room snapshot from before our own "new movie" request may still be in flight. */
const STALE_SNAPSHOT_MS = 3000;

const LEAD_OPTIONS: [number, string][] = [
  [30, "30 секунд"],
  [120, "2 минуты"],
  [600, "10 минут"],
  [0, "весь фильм"],
];
const READY_OPTIONS = [2, 3, 5, 10];

interface HostPrefs {
  preset: string;
  lead: number;
  readyAhead: number;
}

interface HostGrant {
  token: string;
  name: string;
  size: number;
}

export interface Page {
  destroy(): void;
}

export async function renderRoom(container: HTMLElement, roomId: string, autoJoin: boolean): Promise<Page> {
  try {
    const snapshot = await api.getRoom(roomId);
    return new RoomPage(container, roomId, snapshot, autoJoin);
  } catch (err) {
    const notFound = err instanceof ApiError && err.status === 404;
    container.innerHTML = `
      <div class="home"><div class="home-card">
        <a class="logo" href="/">faraway<span>watch</span></a>
        <h1>${notFound ? "Комната не найдена" : "Не удалось открыть комнату"}</h1>
        <p class="muted">${notFound ? "Ссылка устарела или в ней опечатка." : escapeHtml(String(err))}</p>
        <a class="btn primary" href="/">Создать новую комнату</a>
      </div></div>`;
    return { destroy() {} };
  }
}

class RoomPage implements Page {
  private readonly el: HTMLElement;
  private readonly socket: RoomSocket;
  private readonly player: PlayerUI;
  private readonly sync: SyncController;
  private readonly clientId = tabClientId();
  private room: RoomSnapshot;

  /** The stream on the server; what everyone except the host plays. */
  private remote: RemoteSource | null = null;
  private engine: Engine | null = null;
  private engineKey = "";
  private engineNonce = 0;
  private engineError: string | null = null;

  /** The embedded YouTube player, when the room plays a YouTube video and this member has joined. */
  private youtube: YouTubeDriver | null = null;
  private youtubeId = "";
  private youtubeError: string | null = null;

  /** Set while this tab shares the movie. */
  private host: HostController | null = null;
  private hostAttachedAt = 0;
  private hostFatal: string | null = null;
  /** The host is watching the compressed stream instead of the original. */
  private preview = false;
  private picking = false;
  private claiming = false;
  private preparing: string | null = null;
  private prefs: HostPrefs = loadPrefs();

  private disconnected = false;
  private readonly timer: number;
  private readonly liveTimer: number;
  private readonly onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.host && !this.host.stats().complete) e.preventDefault();
  };

  constructor(
    container: HTMLElement,
    private readonly roomId: string,
    snapshot: RoomSnapshot,
    autoJoin: boolean,
  ) {
    this.room = snapshot;
    let name = localStorage.getItem(NAME_KEY);
    if (!name) {
      name = `Гость ${100 + Math.floor(Math.random() * 900)}`;
      localStorage.setItem(NAME_KEY, name);
    }
    const link = `${location.origin}/r/${roomId}`;
    container.innerHTML = `
      <div class="room-page">
        <header class="topbar">
          <a class="logo" href="/" data-link>faraway<span>watch</span></a>
          <div class="share">
            <span class="share-icon">${icon("link")}</span>
            <input class="share-input" data-ref="link" readonly value="${escapeHtml(link)}" />
            <button class="btn primary" data-ref="copy">Скопировать ссылку</button>
          </div>
          <label class="name-field">Ваше имя
            <input data-ref="name" maxlength="40" value="${escapeHtml(name)}" />
          </label>
        </header>
        <main class="room-main">
          <section class="stage" data-ref="stage"></section>
          <aside class="side">
            <div class="panel">
              <div class="panel-title">Фильм</div>
              <div class="file-name" data-ref="file-name"></div>
              <div class="file-meta" data-ref="file-meta"></div>
              <button class="btn primary wide" data-ref="pick">${icon("upload")}<span>Выбрать файл</span></button>
              <input type="file" data-ref="file" hidden accept="video/*,.mkv,.mov,.mp4,.m4v,.webm,.ts" />
              <form class="link-form" data-ref="yt-form">
                <input data-ref="yt-link" placeholder="Ссылка YouTube" aria-label="Ссылка на видео YouTube" inputmode="url" autocomplete="off" spellcheck="false" />
                <button class="btn" type="submit">Открыть</button>
              </form>
              <div class="notice" data-ref="notice"></div>
            </div>
            <div class="panel" data-ref="host-panel" hidden>
              <div class="panel-title">Трансляция</div>
              <label class="field">Качество
                <select data-ref="preset"></select>
              </label>
              <label class="field">Запас вперёд
                <select data-ref="lead"></select>
              </label>
              <label class="field">Стартовый буфер
                <select data-ref="ready"></select>
              </label>
              <label class="field" data-ref="audio-field">Звуковая дорожка
                <select data-ref="audio"></select>
              </label>
              <dl class="stats" data-ref="stats"></dl>
              <div class="panel-note">Не закрывайте вкладку: фильм сжимается и отправляется прямо из неё.</div>
            </div>
            <div class="panel">
              <div class="panel-title with-note">
                <span>Зрители</span>
                <span class="wait-note" data-ref="waiting" hidden></span>
              </div>
              <ul class="members" data-ref="members"></ul>
            </div>
            <div class="panel hint">
              Пробел — пауза, ← → — 5 с, J / L — 10 с, F — полный экран, M — звук
            </div>
          </aside>
        </main>
      </div>`;
    this.el = container.firstElementChild as HTMLElement;

    this.player = new PlayerUI(this.ref("stage"), {
      onTogglePlay: () => {
        if (this.sync.playback?.intent_playing) this.sync.requestPause();
        else this.sync.requestPlay();
      },
      onSeek: (position) => this.sync.requestSeek(position),
      onJoin: () => {
        this.sync.join();
        this.buildEngine(); // a YouTube player is created by this click: sound needs a gesture
        this.updateOverlay();
      },
      onTogglePreview: () => this.togglePreview(),
    });

    this.socket = new RoomSocket(roomId, this.clientId, name);
    this.sync = new SyncController(this.socket);
    this.sync.onAutoplayBlocked = () => this.updateOverlay();
    if (autoJoin) this.sync.join();
    this.socket.on((msg) => this.onMessage(msg));
    this.socket.connect();

    this.bindUi();
    this.applyRoom();
    this.timer = window.setInterval(() => this.updateOverlay(), 300);
    this.liveTimer = window.setInterval(() => this.renderLive(), 500);
    window.addEventListener("beforeunload", this.onBeforeUnload);
  }

  destroy(): void {
    window.clearInterval(this.timer);
    window.clearInterval(this.liveTimer);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    this.socket.close();
    this.sync.destroy();
    this.engine?.destroy();
    this.youtube?.destroy();
    this.host?.destroy();
    this.player.destroy();
  }

  private ref<T extends HTMLElement = HTMLElement>(name: string): T {
    return this.el.querySelector(`[data-ref="${name}"]`) as T;
  }

  // ------------------------------------------------------------------ UI

  private bindUi(): void {
    const linkInput = this.ref<HTMLInputElement>("link");
    this.ref("copy").addEventListener("click", async () => {
      const button = this.ref("copy");
      try {
        await navigator.clipboard.writeText(linkInput.value);
      } catch {
        linkInput.select();
        document.execCommand("copy");
      }
      button.textContent = "Скопировано";
      window.setTimeout(() => (button.textContent = "Скопировать ссылку"), 1500);
    });
    linkInput.addEventListener("focus", () => linkInput.select());

    const nameInput = this.ref<HTMLInputElement>("name");
    nameInput.addEventListener("change", () => {
      const name = nameInput.value.trim() || "Гость";
      nameInput.value = name;
      localStorage.setItem(NAME_KEY, name);
      this.socket.setName(name);
    });

    const fileInput = this.ref<HTMLInputElement>("file");
    this.ref("pick").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (file) void this.onFilePicked(file);
    });

    const videoLink = this.ref<HTMLInputElement>("yt-link");
    this.ref<HTMLFormElement>("yt-form").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.onLinkEntered(videoLink);
    });

    this.ref<HTMLSelectElement>("preset").addEventListener("change", (e) => {
      const value = (e.target as HTMLSelectElement).value;
      this.prefs.preset = value;
      savePrefs(this.prefs);
      this.host?.setPreset(value);
    });
    this.ref<HTMLSelectElement>("lead").addEventListener("change", (e) => {
      const value = Number((e.target as HTMLSelectElement).value);
      this.prefs.lead = value;
      savePrefs(this.prefs);
      this.host?.setLead(value);
    });
    this.ref<HTMLSelectElement>("ready").addEventListener("change", (e) => {
      const value = Number((e.target as HTMLSelectElement).value);
      this.prefs.readyAhead = value;
      savePrefs(this.prefs);
      this.socket.send({ type: "settings", ready_ahead: value });
    });
    this.ref<HTMLSelectElement>("audio").addEventListener("change", (e) => {
      const host = this.host;
      if (!host) return;
      host.setAudioTrack(Number((e.target as HTMLSelectElement).value));
      // The local original switches at once; the stream for viewers a few seconds ahead.
      if (this.viewingOriginal()) {
        this.engineNonce++;
        this.buildEngine();
      }
    });
  }

  private setNotice(text: string | null, error = false): void {
    const el = this.ref("notice");
    el.textContent = text ?? "";
    el.classList.toggle("is-error", error);
  }

  // ------------------------------------------------------------- messages

  private onMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case "open":
        this.disconnected = false;
        this.announceHost();
        break;
      case "close":
        this.disconnected = true;
        break;
      case "not_found":
        this.disconnected = true;
        this.setNotice("Комната удалена", true);
        break;
      case "welcome":
        this.acceptSnapshot(msg.room as RoomSnapshot);
        this.applyPlayback(msg.playback as Playback);
        break;
      case "room":
        this.acceptSnapshot(msg.room as RoomSnapshot);
        break;
      case "members":
        this.room.members = msg.members as MemberPublic[];
        this.renderMembers();
        break;
      case "playback":
        this.applyPlayback(msg.playback as Playback);
        break;
      case "run":
      case "frag":
      case "drop":
        this.onStreamEvent(msg);
        break;
    }
    this.updateOverlay();
  }

  /** The stream on the server gained a run or a fragment, or lost fragments. */
  private onStreamEvent(msg: ServerMessage): void {
    const remote = this.remote;
    if (remote && remote.mediaId === msg.media_id) {
      if (msg.type === "run") remote.addRun(msg.run);
      else if (msg.type === "frag") remote.addFrag(msg.run, msg.frag);
      else remote.drop(msg.frags);
    }
    const host = this.host;
    if (host && host.mediaId === msg.media_id && msg.type === "drop") host.onServerDrop(msg.frags);
  }

  private acceptSnapshot(snapshot: RoomSnapshot): void {
    const host = this.host;
    if (
      host &&
      snapshot.media?.id !== host.mediaId &&
      performance.now() - this.hostAttachedAt < STALE_SNAPSHOT_MS
    ) {
      // Sent before the server learned about the movie we just announced.
      this.room.members = snapshot.members;
      this.renderMembers();
      return;
    }
    this.room = snapshot;
    this.applyRoom();
  }

  private applyPlayback(playback: Playback): void {
    this.sync.setPlayback(playback);
    this.player.setIntentPlaying(playback.intent_playing);
  }

  private applyRoom(): void {
    const media = this.room.media;
    const youtube = this.room.youtube;
    this.sync.readyAhead = this.room.settings.ready_ahead;
    if (this.host && this.host.mediaId !== media?.id) {
      this.stopHosting();
      this.setNotice(
        media || youtube
          ? "Видео в комнате заменили, ваш показ остановлен"
          : "Сервер перезапустился и забыл этот показ. Выберите файл заново",
        true,
      );
    }
    this.player.setEmbedMode(youtube !== null);
    if (youtube) this.player.setDuration(youtube.duration);
    if (!media) {
      this.remote = null;
    } else {
      if (this.remote?.mediaId !== media.id) this.remote = new RemoteSource(media.id);
      this.remote.sync(media.runs);
    }
    this.buildEngine();
    this.renderFile();
    this.renderHostPanel();
    this.renderMembers();
  }

  // --------------------------------------------------------------- engine

  private viewingOriginal(): boolean {
    return Boolean(this.host?.original && !this.preview);
  }

  /** Gives the sync loop the player that fits what the room plays now. */
  private buildEngine(): void {
    const youtube = this.room.youtube;
    if (youtube) {
      this.dropEngine();
      this.buildYouTube(youtube);
      return;
    }
    if (this.youtube) this.dropYouTube();
    this.buildFileEngine();
  }

  private buildYouTube(youtube: YouTubePublic): void {
    if (this.youtube && this.youtubeId === youtube.video_id) return;
    this.dropYouTube();
    // Created only once the viewer has joined; until then the screen shows the join button.
    if (!this.sync.joined) return;
    this.youtubeError = null;
    this.youtubeId = youtube.video_id;
    const driver = new YouTubeDriver(this.player.embedMount, youtube.video_id);
    driver.onUserToggle = (play) => {
      // The viewer clicked the picture inside the YouTube frame: same as our play button.
      const intent = this.sync.playback?.intent_playing ?? false;
      if (play && !intent) this.sync.requestPlay();
      else if (!play && intent) this.sync.requestPause();
    };
    driver.onDuration = (seconds) =>
      this.socket.send({ type: "duration", video_id: youtube.video_id, duration: seconds });
    driver.onError = (message) => {
      if (driver !== this.youtube) return;
      this.youtubeError = message;
      this.sync.leave(); // do not keep the others waiting for a player that cannot play
      this.updateOverlay();
    };
    this.youtube = driver;
    this.player.setExternal(driver);
    this.sync.setDriver(driver);
  }

  private dropYouTube(): void {
    if (!this.youtube) return;
    this.youtube.destroy();
    this.youtube = null;
    this.youtubeId = "";
    this.youtubeError = null;
    this.player.setExternal(null);
    this.sync.setDriver(null);
  }

  private dropEngine(): void {
    if (!this.engine && !this.engineKey) return;
    this.engine?.destroy();
    this.engine = null;
    this.engineError = null;
    this.engineKey = "";
    this.sync.setDriver(null);
  }

  private buildFileEngine(): void {
    const media = this.room.media;
    const host = this.host && this.host.mediaId === media?.id ? this.host : null;
    let source: FragSource | null = null;
    let key = "";
    let maxAhead = STREAM_AHEAD;
    if (media && host) {
      const original = this.preview ? null : host.original;
      source = original ?? host.encoded;
      maxAhead = original ? ORIGINAL_AHEAD : STREAM_AHEAD;
      key = `${media.id}:${original ? "original" : "encoded"}:${this.engineNonce}`;
    } else if (media && this.remote && !this.claiming) {
      source = this.remote;
      key = `${media.id}:remote`;
    }
    this.player.setPreviewToggle(host?.original ? (this.preview ? "preview" : "original") : null);
    if (key === this.engineKey) return;

    const swap = this.engine !== null && this.engineKey.split(":")[0] === media?.id;
    this.engine?.destroy();
    this.engine = null;
    this.engineError = null;
    this.engineKey = key;
    if (!source || !media) {
      this.sync.setDriver(null);
      return;
    }
    const engine: Engine = new Engine({
      video: this.player.video,
      duration: media.duration,
      source,
      maxAhead,
      onError: (text) => this.onEngineError(engine, text),
    });
    this.engine = engine;
    this.player.setDuration(media.duration);
    this.sync.setDriver(new MseDriver(this.player.video, engine), swap ? SWAP_QUIET_MS : 0);
  }

  private onEngineError(engine: Engine, text: string): void {
    if (engine !== this.engine) return;
    if (this.viewingOriginal()) {
      // The browser refused the original as is; the compressed stream always works.
      this.host?.dropOriginal();
      this.setNotice("Оригинал не воспроизводится в этом браузере напрямую — вы видите сжатый поток, как зрители");
      this.preview = false;
      this.buildEngine();
      return;
    }
    this.engineError = text;
    this.updateOverlay();
  }

  private togglePreview(): void {
    const host = this.host;
    if (!host?.original) return;
    this.preview = !this.preview;
    if (this.preview) host.parkOriginal();
    this.buildEngine();
  }

  // -------------------------------------------------------------- hosting

  private async onLinkEntered(input: HTMLInputElement): Promise<void> {
    const videoId = parseYouTubeId(input.value);
    if (!videoId) {
      this.setNotice("Не похоже на ссылку YouTube", true);
      return;
    }
    if (videoId === this.room.youtube?.video_id) {
      input.value = "";
      return;
    }
    const occupied = this.room.media !== null || this.room.youtube !== null;
    if (occupied && !confirm("Заменить текущее видео для всех в комнате?")) return;
    try {
      const snapshot = await api.setYouTube(this.roomId, videoId);
      input.value = "";
      this.setNotice(null);
      this.acceptSnapshot(snapshot);
    } catch (err) {
      this.setNotice(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async onFilePicked(file: File): Promise<void> {
    if (this.picking) return;
    const before = this.room.media;
    const grant = before ? loadGrant(before.id) : null;
    const resume = Boolean(before && grant && grant.name === file.name && grant.size === file.size);
    const occupied = before !== null || this.room.youtube !== null;
    if (occupied && !resume && !confirm("Заменить текущее видео для всех в комнате?")) return;

    this.picking = true;
    this.hostFatal = null;
    this.preparing = "Читаем файл…";
    this.setNotice(this.preparing);
    this.updateOverlay();
    let opened: HostController | null = null;
    try {
      const controller = await HostController.open(file);
      opened = controller;
      const info = controller.info;
      let mediaId: string;
      let token: string;
      let existing: RunPublic[] = [];
      const current = this.room.media;
      if (resume && grant && current && current.id === before!.id && Math.abs(current.duration - info.duration) < 1) {
        mediaId = current.id;
        token = grant.token;
        existing = current.runs;
      } else {
        this.claiming = true;
        const created = await api.createMedia(this.roomId, {
          name: file.name,
          size: file.size,
          duration: info.duration,
          video: { width: info.video.width, height: info.video.height, codec: info.video.codec ?? "" },
        });
        mediaId = created.media.id;
        token = created.host_token;
        saveGrant(mediaId, { token, name: file.name, size: file.size });
        if (this.room.media?.id !== mediaId) {
          this.room.media = { ...created.media, host_online: true };
          this.room.youtube = null;
        }
      }

      this.stopHosting();
      const known = this.prefs.preset === "auto" || controller.presets.some((p) => p.id === this.prefs.preset);
      controller.settings.preset = known ? this.prefs.preset : "auto";
      controller.settings.lead = this.prefs.lead;
      controller.onNotice = (message) => this.setNotice(message);
      controller.onFatal = (message) => {
        this.hostFatal = message;
        this.setNotice(message, true);
        this.updateOverlay();
      };
      controller.onOriginalFailed = () => {
        this.setNotice("Оригинал не удалось прочитать для просмотра — вы видите сжатый поток, как зрители");
        this.preview = false;
        this.buildEngine();
      };
      controller.attach(mediaId, token, existing, () => this.sync.roomState()?.position ?? 0);
      this.host = controller;
      opened = null; // owned by the page from here on
      this.hostAttachedAt = performance.now();
      this.claiming = false;
      this.preview = false;
      this.announceHost();
      if (this.prefs.readyAhead !== this.room.settings.ready_ahead) {
        this.socket.send({ type: "settings", ready_ahead: this.prefs.readyAhead });
      }
      this.applyRoom();

      this.preparing = controller.settings.preset === "auto" ? "Измеряем скорость отправки…" : null;
      this.setNotice(this.preparing);
      await controller.start();
      if (this.host === controller && !this.hostFatal) this.setNotice(null);
    } catch (err) {
      opened?.destroy();
      this.setNotice(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.claiming = false;
      this.picking = false;
      this.preparing = null;
      this.buildEngine();
      this.updateOverlay();
    }
  }

  private stopHosting(): void {
    this.host?.destroy();
    this.host = null;
    this.hostFatal = null;
    this.preview = false;
  }

  /** The server forgets who hosts when the socket drops, so say it on every connect. */
  private announceHost(): void {
    const host = this.host;
    const grant = host ? loadGrant(host.mediaId) : null;
    if (host && grant) this.socket.send({ type: "host", media_id: host.mediaId, token: grant.token });
  }

  // --------------------------------------------------------------- render

  private renderFile(): void {
    const media = this.room.media;
    const youtube = this.room.youtube;
    const pickLabel = this.ref("pick").querySelector("span")!;
    const resumable = Boolean(media && !this.host && loadGrant(media.id));
    pickLabel.textContent = resumable ? "Продолжить показ" : media ? "Выбрать другой файл" : "Выбрать файл";

    if (youtube) {
      this.ref("file-name").textContent = "Видео с YouTube";
      const parts = [`youtu.be/${youtube.video_id}`];
      if (youtube.duration > 0) parts.push(formatTime(youtube.duration));
      parts.push("каждый смотрит его напрямую с YouTube");
      this.ref("file-meta").textContent = parts.join(" · ");
      return;
    }
    if (!media) {
      this.ref("file-name").textContent = "Видео не выбрано";
      this.ref("file-meta").textContent =
        "Выберите видео на своём компьютере (файл остаётся у вас, зрителям уходит сжатый поток) или вставьте ссылку на YouTube.";
      return;
    }
    this.ref("file-name").textContent = media.name;
    const parts = [formatBytes(media.size)];
    if (media.video.width && media.video.height) parts.push(`${media.video.width}×${media.video.height}`);
    if (media.video.codec) parts.push(media.video.codec.toUpperCase());
    parts.push(formatTime(media.duration));
    if (resumable) parts.push("выберите тот же файл, чтобы продолжить показ");
    this.ref("file-meta").textContent = parts.join(" · ");
  }

  private renderHostPanel(): void {
    const host = this.host;
    const panel = this.ref("host-panel");
    panel.hidden = !host;
    if (!host) return;

    const preset = this.ref<HTMLSelectElement>("preset");
    fillSelect(
      preset,
      [["auto", "Авто"] as [string, string]].concat(
        host.presets.map((p) => [p.id, `${p.label} · ${(p.videoBitrate / 1e6).toFixed(1)} Мбит/с`]),
      ),
      host.settings.preset,
    );
    fillSelect(
      this.ref<HTMLSelectElement>("lead"),
      LEAD_OPTIONS.map(([value, label]) => [String(value), label]),
      String(host.settings.lead),
    );
    fillSelect(
      this.ref<HTMLSelectElement>("ready"),
      READY_OPTIONS.map((value) => [String(value), `${value} с`]),
      String(this.room.settings.ready_ahead),
    );
    const tracks = host.info.audio;
    this.ref("audio-field").hidden = tracks.length < 2;
    fillSelect(
      this.ref<HTMLSelectElement>("audio"),
      tracks.map((track, i) => [String(track.id), audioLabel(track, i)]),
      String(host.settings.audioTrack),
    );
  }

  /** Numbers that change all the time: host statistics and what is on the server. */
  private renderLive(): void {
    const media = this.room.media;
    const host = this.host;
    if (!media) {
      this.player.setUploaded(null);
      return;
    }
    const ranges = host ? host.uploadedRanges() : (this.remote?.index.ranges() ?? []);
    this.player.setUploaded(ranges.map(([s, e]) => [s / media.duration, e / media.duration] as [number, number]));
    if (!host) return;

    const stats = host.stats();
    const rows: [string, string][] = [
      ["Качество", stats.auto ? `${stats.preset.label} (авто)` : stats.preset.label],
      ["Сжатие", stats.encodeSpeed === null ? "—" : `в ${stats.encodeSpeed.toFixed(1)}× быстрее просмотра`],
      ["Отправка", stats.uploadBps === null ? "—" : `${(stats.uploadBps / 1e6).toFixed(1)} Мбит/с`],
      ["На сервере", stats.complete ? "до конца фильма" : `на ${formatSpan(stats.viewerLead)} вперёд`],
    ];
    if (stats.pendingSeconds >= 1) rows.push(["Ждёт отправки", formatSpan(stats.pendingSeconds)]);
    this.ref("stats").innerHTML = rows
      .map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`)
      .join("");
  }

  private renderMembers(): void {
    const list = this.ref("members");
    list.innerHTML = this.room.members
      .map((m) => {
        const me = m.id === this.clientId;
        let status = "смотрит";
        let cls = "ok";
        if (!m.joined) {
          status = "ещё не нажал «Присоединиться»";
          cls = "idle";
        } else if (m.stalled) {
          status = this.room.youtube ? "загрузка или реклама" : "буферизация";
          cls = "wait";
        } else if (this.sync.playback?.paused && !m.ready) {
          status = this.room.youtube ? "загрузка или реклама" : "загружает";
          cls = "wait";
        }
        return `<li class="member">
          <span class="dot ${cls}"></span>
          <span class="member-name">${escapeHtml(m.name)}${me ? ' <span class="muted">(вы)</span>' : ""}</span>
          ${m.host ? `<span class="badge">${icon("upload")}показывает</span>` : ""}
          <span class="member-status">${status}</span></li>`;
      })
      .join("");
  }

  private updateOverlay(): void {
    const media = this.room.media;
    const playback = this.sync.playback;
    // The room stands still until these members have loaded the next part. Who they
    // are is shown next to the list of viewers; the picture only gets the spinner.
    const waitingFor = playback?.intent_playing && playback.paused ? playback.waiting_for : [];
    this.renderWaiting(waitingFor);
    this.player.setBuffering(this.sync.locallyBuffering || (this.sync.joined && waitingFor.length > 0));
    let overlay: Overlay = { kind: "none" };

    if (this.disconnected) {
      overlay = { kind: "message", text: "Нет соединения с сервером, переподключаемся…", spinner: true };
    } else if (this.preparing && !this.engine) {
      overlay = { kind: "message", text: this.preparing, spinner: true };
    } else if (!media && !this.room.youtube) {
      overlay = { kind: "message", text: "Выберите файл или вставьте ссылку YouTube справа, чтобы начать" };
    } else if (this.youtubeError) {
      overlay = { kind: "message", text: this.youtubeError, error: true };
    } else if (this.engineError) {
      overlay = { kind: "message", text: this.engineError, error: true };
    } else if (this.hostFatal) {
      overlay = { kind: "message", text: this.hostFatal, error: true };
    } else if (!this.sync.joined) {
      overlay = { kind: "join" };
    } else if (
      playback &&
      waitingFor.length &&
      media !== null &&
      !this.host &&
      !media.host_online &&
      this.waitingForStream(playback.position)
    ) {
      // Not an ordinary wait: nothing will arrive until the host is back.
      overlay = {
        kind: "message",
        text: "Эта часть фильма ещё не отправлена, а тот, кто показывает фильм, сейчас не в комнате",
        spinner: true,
      };
    }
    this.player.setOverlay(overlay);
  }

  /** Who the room is waiting for, in the title of the viewers panel. */
  private renderWaiting(names: string[]): void {
    const note = this.ref("waiting");
    const text = names.length ? `Ждём: ${names.join(", ")}` : "";
    if (note.dataset.text === text) return;
    note.dataset.text = text;
    note.hidden = !text;
    note.title = text;
    note.innerHTML = text ? `<span class="spinner"></span><span class="wait-names">${escapeHtml(text)}</span>` : "";
  }

  /** True if the server has nothing (yet) for the given movie time. */
  private waitingForStream(position: number): boolean {
    const index = this.remote?.index;
    return !index || index.coveredUntil(position) - position < 0.5;
  }
}

function fillSelect(select: HTMLSelectElement, options: [string, string][], value: string): void {
  const signature = JSON.stringify(options);
  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature;
    select.innerHTML = options.map(([v, label]) => `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`).join("");
  }
  if (document.activeElement !== select) select.value = value;
}

function audioLabel(track: AudioTrackInfo, index: number): string {
  const parts = [track.name || `Дорожка ${index + 1}`];
  if (track.language && track.language !== "und") parts.push(track.language);
  if (track.codec) parts.push(track.codec.toUpperCase());
  if (track.channels) parts.push(track.channels > 2 ? `${track.channels} кан.` : track.channels === 2 ? "стерео" : "моно");
  return parts.join(" · ");
}

function formatSpan(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} с`;
  return `${Math.round(seconds / 60)} мин`;
}

function loadPrefs(): HostPrefs {
  const prefs: HostPrefs = { preset: "auto", lead: 120, readyAhead: 3 };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    if (typeof saved.preset === "string") prefs.preset = saved.preset;
    if (LEAD_OPTIONS.some(([value]) => value === saved.lead)) prefs.lead = saved.lead;
    if (READY_OPTIONS.includes(saved.readyAhead)) prefs.readyAhead = saved.readyAhead;
  } catch {
    /* defaults */
  }
  return prefs;
}

function savePrefs(prefs: HostPrefs): void {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

function loadGrant(mediaId: string): HostGrant | null {
  try {
    const grant = JSON.parse(localStorage.getItem(hostKey(mediaId)) ?? "null");
    return grant && typeof grant.token === "string" ? (grant as HostGrant) : null;
  } catch {
    return null;
  }
}

function saveGrant(mediaId: string, grant: HostGrant): void {
  // Grants of earlier movies are useless once their rooms move on.
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key?.startsWith("fw-host-") && key !== PREFS_KEY) localStorage.removeItem(key);
  }
  localStorage.setItem(hostKey(mediaId), JSON.stringify(grant));
}

function tabClientId(): string {
  const key = "fw-client-id";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionStorage.setItem(key, id);
  }
  return id;
}
