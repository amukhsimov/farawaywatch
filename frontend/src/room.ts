import { api, ApiError, type MediaPublic, type MemberPublic, type Playback, type RoomSnapshot } from "./api";
import { StreamEngine } from "./engine";
import { escapeHtml, formatBytes, formatRate } from "./format";
import { icon } from "./icons";
import { PlayerUI, type Overlay } from "./player";
import { RoomSocket, type ServerMessage } from "./socket";
import { SyncController } from "./sync";
import { headDigest, Uploader, type UploadStats } from "./uploader";

const NAME_KEY = "fw-name";
const uploadTokenKey = (mediaId: string) => `fw-upload-${mediaId}`;
const audioKey = (mediaId: string) => `fw-audio-${mediaId}`;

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
  private engine: StreamEngine | null = null;
  private engineKey = "";
  private uploader: Uploader | null = null;
  private uploadStats: UploadStats | null = null;
  private engineError: string | null = null;
  private disconnected = false;
  private readonly timer: number;
  private readonly onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.uploader && !this.uploader.complete) e.preventDefault();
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
              <div class="upload" data-ref="upload">
                <div class="upload-bar"><div class="upload-map" data-ref="upload-map"></div></div>
                <div class="upload-text" data-ref="upload-text"></div>
              </div>
              <button class="btn primary wide" data-ref="pick">${icon("upload")}<span>Выбрать файл</span></button>
              <input type="file" data-ref="file" hidden accept="video/*,.mkv,.mov,.mp4,.m4v,.avi,.webm,.ts" />
              <div class="notice" data-ref="notice"></div>
            </div>
            <div class="panel">
              <div class="panel-title">Зрители</div>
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
        this.updateOverlay();
      },
      onAudioTrack: (index) => {
        const media = this.room.media;
        if (!media) return;
        localStorage.setItem(audioKey(media.id), String(index));
        this.ensureEngine();
      },
    });

    this.socket = new RoomSocket(roomId, this.clientId, name);
    this.sync = new SyncController(this.player.video, this.socket);
    this.sync.onAutoplayBlocked = () => this.updateOverlay();
    if (autoJoin) this.sync.join();
    this.socket.on((msg) => this.onMessage(msg));
    this.socket.connect();

    this.bindUi();
    this.applyRoom();
    this.timer = window.setInterval(() => this.updateOverlay(), 300);
    window.addEventListener("beforeunload", this.onBeforeUnload);
  }

  destroy(): void {
    window.clearInterval(this.timer);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    this.socket.close();
    this.sync.destroy();
    this.engine?.destroy();
    this.uploader?.stop();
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
        this.announceUploader();
        break;
      case "close":
        this.disconnected = true;
        break;
      case "not_found":
        this.disconnected = true;
        this.setNotice("Комната удалена", true);
        break;
      case "welcome":
        this.room = msg.room as RoomSnapshot;
        this.applyRoom();
        this.applyPlayback(msg.playback as Playback);
        break;
      case "room":
        this.room = msg.room as RoomSnapshot;
        this.applyRoom();
        break;
      case "members":
        this.room.members = msg.members as MemberPublic[];
        this.renderMembers();
        break;
      case "playback":
        this.applyPlayback(msg.playback as Playback);
        break;
      case "progress": {
        const media = this.room.media;
        if (media && media.id === msg.media_id) {
          media.received = msg.received;
          media.complete = msg.received >= msg.n_chunks;
          media.ranges = msg.ranges;
          this.renderUpload();
        }
        break;
      }
      case "demand": {
        const uploader = this.uploader;
        if (uploader && uploader.mediaId === msg.media_id) uploader.demand(msg.chunk);
        break;
      }
    }
    this.updateOverlay();
  }

  private applyPlayback(playback: Playback): void {
    this.sync.setPlayback(playback);
    this.player.setIntentPlaying(playback.intent_playing);
  }

  private applyRoom(): void {
    const media = this.room.media;
    if (this.uploader && this.uploader.mediaId !== media?.id) {
      this.uploader.stop();
      this.uploader = null;
      this.uploadStats = null;
    }
    this.ensureEngine();
    this.renderFile();
    this.renderUpload();
    this.renderMembers();
  }

  // --------------------------------------------------------------- engine

  private ensureEngine(): void {
    const media = this.room.media;
    const info = media?.info;
    if (!media || !info || media.error) {
      if (this.engine) {
        this.engine.destroy();
        this.engine = null;
        this.engineKey = "";
        this.sync.setEngine(null);
      }
      return;
    }
    const saved = localStorage.getItem(audioKey(media.id));
    const savedIndex = saved === null ? null : Number(saved);
    const audio = info.audio.some((a) => a.index === savedIndex) ? savedIndex : info.default_audio;
    const key = `${media.id}:${audio}`;
    if (key === this.engineKey) return;

    this.engine?.destroy();
    this.engineError = null;
    this.engineKey = key;
    this.engine = new StreamEngine({
      video: this.player.video,
      roomId: this.roomId,
      mediaId: media.id,
      duration: info.duration,
      audioIndex: audio,
      onNotice: (text) => this.setNotice(text),
      onError: (text) => {
        this.engineError = text;
        this.updateOverlay();
      },
    });
    this.player.setDuration(info.duration);
    this.player.setAudioTracks(info.audio, audio);
    this.sync.setEngine(this.engine);
  }

  // --------------------------------------------------------------- upload

  private async onFilePicked(file: File): Promise<void> {
    const media = this.room.media;
    const token = media ? localStorage.getItem(uploadTokenKey(media.id)) : null;
    try {
      if (media && token && !media.complete && file.size === media.size) {
        this.setNotice("Проверяем файл…");
        const digest = await headDigest(file, media.chunk_size);
        const result = await api.resume(media.id, token, file.size, digest);
        if (result.ok) {
          this.setNotice(null);
          this.startUploader(file, media, token, result.ranges ?? []);
          return;
        }
        if (!confirm(`${result.reason ?? "Файл не совпадает"}. Загрузить его как новый фильм?`)) {
          this.setNotice(null);
          return;
        }
      } else if (media && !confirm("Заменить текущий фильм для всех в комнате?")) {
        return;
      }
      this.setNotice("Создаём загрузку…");
      const created = await api.createMedia(this.roomId, file.name, file.size);
      localStorage.setItem(uploadTokenKey(created.media.id), created.upload_token);
      this.setNotice(null);
      this.startUploader(file, created.media, created.upload_token, []);
    } catch (err) {
      this.setNotice(err instanceof Error ? err.message : String(err), true);
    }
  }

  private startUploader(file: File, media: MediaPublic, token: string, ranges: [number, number][]): void {
    this.uploader?.stop();
    const uploader = new Uploader(file, media.id, token, media.chunk_size, media.n_chunks, ranges);
    uploader.onProgress = (stats) => {
      this.uploadStats = stats;
      this.renderUpload();
    };
    uploader.onError = (message) => this.setNotice(`Ошибка загрузки: ${message}. Повторяем…`, true);
    uploader.onComplete = () => {
      this.setNotice(null);
      localStorage.removeItem(uploadTokenKey(media.id));
      this.renderUpload();
    };
    this.uploader = uploader;
    uploader.start();
    this.announceUploader();
  }

  private announceUploader(): void {
    const uploader = this.uploader;
    if (!uploader || uploader.complete) return;
    const token = localStorage.getItem(uploadTokenKey(uploader.mediaId));
    if (token) this.socket.send({ type: "uploader", media_id: uploader.mediaId, token });
  }

  // --------------------------------------------------------------- render

  private renderFile(): void {
    const media = this.room.media;
    const pickLabel = this.ref("pick").querySelector("span")!;
    const resumable = media && !media.complete && !this.uploader && localStorage.getItem(uploadTokenKey(media.id));
    pickLabel.textContent = resumable ? "Продолжить загрузку" : media ? "Выбрать другой файл" : "Выбрать файл";

    if (!media) {
      this.ref("file-name").textContent = "Файл не выбран";
      this.ref("file-meta").textContent = "Выберите видео на своём компьютере. Смотреть можно сразу, пока оно загружается.";
      return;
    }
    this.ref("file-name").textContent = media.name;
    const info = media.info;
    const parts = [formatBytes(media.size)];
    if (info) {
      const v = info.video;
      if (v.width && v.height) parts.push(`${v.width}×${v.height}`);
      if (v.codec) parts.push(v.codec.toUpperCase());
      const audio = info.audio.find((a) => a.index === this.currentAudio()) ?? null;
      if (audio) parts.push(audio.browser_playable ? audio.codec.toUpperCase() : `${audio.codec.toUpperCase()} → перекодируется`);
    } else if (!media.error) {
      parts.push("читаем файл…");
    }
    if (resumable) parts.push("выберите тот же файл, чтобы продолжить загрузку");
    this.ref("file-meta").textContent = parts.join(" · ");
  }

  private currentAudio(): number | null {
    const index = Number(this.engineKey.split(":")[1]);
    return Number.isFinite(index) ? index : null;
  }

  private renderUpload(): void {
    const media = this.room.media;
    const box = this.ref("upload");
    if (!media) {
      box.hidden = true;
      this.player.setUploaded(null);
      return;
    }
    box.hidden = false;
    const ranges = media.ranges ?? [];
    const map = this.ref("upload-map");
    map.innerHTML = ranges
      .map(([s, e]) => `<div style="left:${(s / media.n_chunks) * 100}%;width:${((e - s) / media.n_chunks) * 100}%"></div>`)
      .join("");

    const percent = Math.floor((media.received / media.n_chunks) * 100);
    let text: string;
    if (media.complete) {
      text = "Файл целиком на сервере";
    } else {
      text = `На сервере ${percent}% из ${formatBytes(media.size)}`;
      if (this.uploader && this.uploadStats) text += ` · отправка ${formatRate(this.uploadStats.bytesPerSecond)}`;
      else if (!media.uploader_online) text += " · загрузчик офлайн";
    }
    this.ref("upload-text").textContent = text;
    // Byte ranges map to time only approximately, which is fine for a hint on the progress bar.
    this.player.setUploaded(
      media.complete ? null : ranges.map(([s, e]) => [s / media.n_chunks, e / media.n_chunks] as [number, number]),
    );
    this.renderFile();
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
          status = "буферизация";
          cls = "wait";
        } else if (this.sync.playback?.paused && !m.ready) {
          status = "загружает";
          cls = "wait";
        }
        return `<li class="member">
          <span class="dot ${cls}"></span>
          <span class="member-name">${escapeHtml(m.name)}${me ? ' <span class="muted">(вы)</span>' : ""}</span>
          ${m.uploading ? `<span class="badge">${icon("upload")}файл</span>` : ""}
          <span class="member-status">${status}</span></li>`;
      })
      .join("");
  }

  private updateOverlay(): void {
    const media = this.room.media;
    const playback = this.sync.playback;
    this.player.setBuffering(this.sync.locallyBuffering);
    let overlay: Overlay = { kind: "none" };

    if (this.disconnected) {
      overlay = { kind: "message", text: "Нет соединения с сервером, переподключаемся…", spinner: true };
    } else if (!media) {
      overlay = { kind: "message", text: "Выберите файл справа, чтобы начать" };
    } else if (media.error) {
      overlay = { kind: "message", text: media.error, error: true };
    } else if (this.engineError) {
      overlay = { kind: "message", text: this.engineError, error: true };
    } else if (!media.info) {
      const waitingUploader = !media.uploader_online && !this.uploader;
      overlay = {
        kind: "message",
        text: waitingUploader ? "Ждём, пока загрузчик откроет комнату…" : "Читаем файл…",
        spinner: true,
      };
    } else if (!this.sync.joined) {
      overlay = { kind: "join" };
    } else if (playback?.intent_playing && playback.paused && playback.waiting_for.length) {
      const offline = !media.complete && !media.uploader_online;
      overlay = {
        kind: "message",
        text: offline
          ? "Эта часть фильма ещё не на сервере, а загрузчик офлайн"
          : `Ждём: ${playback.waiting_for.join(", ")}`,
        spinner: true,
      };
    }
    this.player.setOverlay(overlay);
  }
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
