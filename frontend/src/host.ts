import { api, ApiError } from "./api";
import { FragIndex } from "./fragindex";
import { Producer } from "./producer";
import { ByteCache, fetchBytes, fragUrl, initUrl, type FragSource, type RunPublic } from "./sources";
import { PRESETS, requiredUplink, type FileInfo, type FragMeta, type Preset, type RunMeta } from "./types";

const TICK_MS = 400;
const EPS = 1e-3;
const END_EPS = 0.5;
const KEYFRAME_INTERVAL = 2; // seconds; also the length of one fragment
const MAX_PENDING_SECONDS = 20; // encoded but not yet uploaded
const UPLOAD_CONCURRENCY = 2;
const UPLOAD_RETRY_MS = 1500;
/** A quality or audio change takes effect this far ahead of the playhead. */
const SUPERSEDE_DELAY = 5;
const ENCODED_CACHE_BYTES = 384 * 1024 * 1024;
const ORIGINAL_AHEAD = 15;
const ORIGINAL_KEEP_BEHIND = 5;
const ORIGINAL_AUDIO_BITRATE = 192_000;
const AUTO_CHECK_MS = 5000;
const AUTO_WINDOW_MS = 15000;
const AUTO_COOLDOWN_MS = 25000;
const DEFAULT_PRESET = "720p";
const RUN_STARTUP_MS = 3000;
const PROBE_BYTES = 2 * 1024 * 1024;
const PROBE_MAX_MS = 3000;

const fragKey = (frag: { run: number; seq: number }) => `${frag.run}:${frag.seq}`;

export interface HostSettings {
  /** Preset id, or "auto" to pick by the measured upload speed. */
  preset: string;
  /** Seconds of stream to keep ready ahead of the playhead; 0 = no limit. */
  lead: number;
  audioTrack: number | null;
}

export interface HostStats {
  preset: Preset;
  auto: boolean;
  /** Encoding speed relative to real time, when known. */
  encodeSpeed: number | null;
  /** Bit/s sent to the server over the last seconds, when known. */
  uploadBps: number | null;
  /** Seconds of stream on the server ahead of the room position. */
  viewerLead: number;
  /** Seconds encoded but not uploaded yet. */
  pendingSeconds: number;
  /** Everything up to the end of the movie is on the server. */
  complete: boolean;
}

interface ActiveRun {
  run: number;
  presetId: string;
  audioTrack: number | null;
  /** Movie time the run started at. */
  at: number;
  /** Movie time up to which its fragments have arrived. */
  frontier: number;
  floor: boolean;
  startedAt: number;
  ended: boolean;
}

/** Whether MSE in this browser can play a track if it is copied as is. */
function playable(kind: "video" | "audio", codecString: string | null): boolean {
  return Boolean(codecString) && MediaSource.isTypeSupported(`${kind}/mp4; codecs="${codecString}"`);
}

/**
 * The host's local copy of the movie: the original video repackaged from the
 * file on disk (audio is re-encoded only when the browser cannot play it).
 * Nothing here touches the network.
 */
class OriginalFeed implements FragSource {
  readonly index = new FragIndex();
  private readonly cache = new ByteCache();
  private readonly inits = new Map<number, Uint8Array>();
  private active: { run: number; frontier: number; ended: boolean } | null = null;
  private nextRun = 1;
  onError: (message: string) => void = () => {};

  constructor(
    private readonly producer: Producer,
    private readonly info: FileInfo,
    private readonly audioTrack: () => number | null,
  ) {
    producer.events = {
      onRun: (run, init) => {
        if (run.id !== this.active?.run) return;
        this.inits.set(run.id, init);
        this.index.addRun(run);
      },
      onFrag: (frag, data) => {
        if (frag.run !== this.active?.run) return;
        this.cache.put(frag.run, frag.seq, data);
        this.index.addFrag(frag);
        this.active.frontier = frag.end;
      },
      onEnd: (run) => {
        if (run === this.active?.run) this.active.ended = true;
      },
      onError: (_run, message) => this.onError(message),
    };
  }

  init(run: number): Promise<Uint8Array> {
    const bytes = this.inits.get(run);
    return bytes ? Promise.resolve(bytes) : Promise.reject(new Error("init segment is gone"));
  }

  data(frag: FragMeta): Promise<Uint8Array> {
    const bytes = this.cache.get(frag.run, frag.seq);
    return bytes ? Promise.resolve(bytes) : Promise.reject(new Error("fragment is gone"));
  }

  want(t: number): void {
    const active = this.active;
    // The running job gets there by itself if `t` is right at its frontier.
    const coming = active !== null && t >= active.frontier - 0.25 && t <= active.frontier + 0.5;
    if (coming && !active.ended) this.producer.setLimit(active.run, t + ORIGINAL_AHEAD);
    else if (!coming && t < this.info.duration - END_EPS) this.restart(t);
    // Pieces behind the player's cursor are already in its buffer.
    for (const frag of this.index.removeWhere((f) => f.end < t - ORIGINAL_KEEP_BEHIND || f.start > t + 120)) {
      this.cache.delete(frag.run, frag.seq);
    }
  }

  /** Forget everything (the audio track changed). */
  reset(): void {
    this.park();
    this.index.clear();
    this.cache.clear();
    this.inits.clear();
  }

  /** Stop producing, e.g. while the host watches the compressed stream instead. */
  park(): void {
    this.producer.stop();
    this.active = null;
  }

  private restart(t: number): void {
    const track = this.info.audio.find((a) => a.id === this.audioTrack()) ?? null;
    const run = this.nextRun++;
    this.active = { run, frontier: t, ended: false };
    this.producer.start({
      run,
      label: "оригинал",
      floor: false,
      at: t,
      limit: t + ORIGINAL_AHEAD,
      video: null,
      audioTrack: track?.id ?? null,
      // 5.1 AAC is downmixed too: some layouts break the browser's MP4 parser.
      audioCopy: Boolean(
        track && (track.codec === "aac" || track.codec === "opus") && track.channels <= 2 && playable("audio", track.codecString),
      ),
      audioBitrate: ORIGINAL_AUDIO_BITRATE,
    });
  }
}

/**
 * Everything the sharing side does: plays the file locally, compresses it
 * ahead of the playhead in a worker, uploads the pieces and keeps statistics.
 */
export class HostController {
  readonly presets: Preset[];
  /** The compressed stream exactly as it is sent, read from memory where possible. */
  readonly encoded: FragSource;
  settings: HostSettings;
  onNotice: (message: string) => void = () => {};
  /** Sharing cannot continue (the encoder failed or the server dropped the movie). */
  onFatal: (message: string) => void = () => {};
  /** The local original cannot be played; only the compressed stream is left. */
  onOriginalFailed: (message: string) => void = () => {};

  private originalFeed: OriginalFeed | null = null;
  private originalProducer: Producer | null = null;

  private readonly encIndex = new FragIndex();
  private readonly encCache = new ByteCache();
  private readonly encInits = new Map<number, Uint8Array>();
  private readonly initUploads = new Map<number, Promise<void>>();
  private readonly uploaded = new Set<string>();
  private readonly uploading = new Map<string, AbortController>();
  private active: ActiveRun | null = null;
  /** Movie time from which older encodes no longer count, until the replacing run exists. */
  private pendingFloor: number | null = null;
  private lastRunId = 0;
  private leadCap = Infinity;
  /** Where the stream actually ended, if the encoder ran out of video before the nominal duration. */
  private endAt = Infinity;
  private autoPreset: Preset;
  private lastAutoChange = 0;
  private lastAutoCheck = 0;

  private id = "";
  private token = "";
  private position: () => number = () => 0;
  private running = false;
  private destroyed = false;
  private timer: number | undefined;
  private lastTick = 0;
  private uploadedBytes = 0;
  private busyMs = 0;
  private samples: { at: number; bytes: number; busy: number }[] = [];
  private speedSamples: { work: number; media: number }[] = [];

  private constructor(
    readonly info: FileInfo,
    originalProducer: Producer,
    private readonly encoder: Producer,
  ) {
    const fitting = PRESETS.filter((p) => p.height <= Math.max(info.video.height, 480));
    this.presets = fitting.length ? fitting : [PRESETS[PRESETS.length - 1]];
    this.autoPreset = this.presets.find((p) => p.id === DEFAULT_PRESET) ?? this.presets[0];
    const defaultAudio = info.audio.find((a) => a.isDefault) ?? info.audio[0] ?? null;
    this.settings = { preset: "auto", lead: 120, audioTrack: defaultAudio?.id ?? null };

    if (playable("video", info.video.codecString)) {
      this.originalProducer = originalProducer;
      this.originalFeed = new OriginalFeed(originalProducer, info, () => this.settings.audioTrack);
      this.originalFeed.onError = (message) => {
        this.dropOriginal();
        this.onOriginalFailed(message);
      };
    } else {
      originalProducer.destroy();
    }

    this.encoded = {
      index: this.encIndex,
      init: (run) => {
        const bytes = this.encInits.get(run);
        if (bytes) return Promise.resolve(bytes);
        return fetchBytes(initUrl(this.id, run)).then((fetched) => {
          this.encInits.set(run, fetched);
          return fetched;
        });
      },
      data: (frag) => {
        const bytes = this.encCache.get(frag.run, frag.seq);
        if (bytes) return Promise.resolve(bytes);
        // Dropped from memory to save space; the server has the same bytes.
        if (this.uploaded.has(fragKey(frag))) return fetchBytes(fragUrl(this.id, frag.run, frag.seq));
        return Promise.reject(new Error("fragment is gone"));
      },
      want: () => {
        /* encoding follows the room position, see schedule() */
      },
    };

    this.encoder.events = {
      onRun: (run, init) => this.onEncodedRun(run, init),
      onFrag: (frag, data, workMs) => this.onEncodedFrag(frag, data, workMs),
      onEnd: (run) => {
        const active = this.active;
        if (run !== active?.run) return;
        active.ended = true;
        if (active.frontier < this.info.duration - END_EPS) this.endAt = Math.min(this.endAt, active.frontier);
      },
      onError: (_run, message) => this.fatal(message),
    };
  }

  /** Opens the file in the workers and reports what is in it. */
  static async open(file: File): Promise<HostController> {
    const originalProducer = new Producer();
    const encoder = new Producer();
    try {
      const [info] = await Promise.all([encoder.open(file), originalProducer.open(file)]);
      if (!info.video.decodable) {
        throw new Error(`Этот браузер не умеет декодировать видео файла (${info.video.codec ?? "неизвестный кодек"})`);
      }
      if (!info.canEncodeVideo) throw new Error("Этот браузер не умеет сжимать видео (нет кодировщика H.264)");
      return new HostController(info, originalProducer, encoder);
    } catch (err) {
      originalProducer.destroy();
      encoder.destroy();
      throw err;
    }
  }

  /**
   * Binds the controller to a media entry on the server. `existing` are runs the
   * server already has from an earlier session of this host (after a reload).
   * Local playback of the original works from here on; sharing begins with start().
   */
  attach(mediaId: string, token: string, existing: RunPublic[], position: () => number): void {
    this.id = mediaId;
    this.token = token;
    this.position = position;
    for (const run of existing) {
      this.encIndex.addRun({ id: run.id, start: run.start, mime: run.mime, label: run.label, floor: run.floor });
      this.lastRunId = Math.max(this.lastRunId, run.id);
      for (const [seq, start, end, size] of run.frags) {
        this.encIndex.addFrag({ run: run.id, seq, start, end, size });
        this.uploaded.add(fragKey({ run: run.id, seq }));
      }
    }
  }

  /** Starts compressing and uploading. In auto mode the upload speed is measured first. */
  async start(): Promise<void> {
    if (this.settings.preset === "auto") await this.pickPresetByUplink();
    if (this.destroyed) return;
    this.running = true;
    this.lastTick = performance.now();
    // Give the first measurements time to settle before auto mode may react.
    this.lastAutoChange = this.lastTick - AUTO_COOLDOWN_MS + AUTO_WINDOW_MS;
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  destroy(): void {
    this.destroyed = true;
    this.running = false;
    window.clearInterval(this.timer);
    for (const controller of this.uploading.values()) controller.abort();
    this.uploading.clear();
    this.dropOriginal();
    this.encoder.destroy();
  }

  /**
   * The movie straight from disk in its original quality, or null when this
   * browser cannot play the file's video codec as is.
   */
  get original(): FragSource | null {
    return this.originalFeed;
  }

  /** Pause local repackaging while the host watches the compressed stream instead. */
  parkOriginal(): void {
    this.originalFeed?.park();
  }

  /** Gives up on local playback of the original (it failed); the compressed stream is used instead. */
  dropOriginal(): void {
    this.originalProducer?.destroy();
    this.originalProducer = null;
    this.originalFeed = null;
  }

  get mediaId(): string {
    return this.id;
  }

  /** End of the stream in movie time. */
  private get end(): number {
    return Math.min(this.info.duration, this.endAt);
  }

  // ---------------------------------------------------------------- settings

  get preset(): Preset {
    if (this.settings.preset === "auto") return this.autoPreset;
    return this.presets.find((p) => p.id === this.settings.preset) ?? this.autoPreset;
  }

  setPreset(id: string): void {
    const before = this.preset.id;
    if (id !== "auto") this.autoPreset = this.presets.find((p) => p.id === id) ?? this.autoPreset;
    this.settings.preset = id;
    if (this.preset.id !== before) this.supersede(this.position() + SUPERSEDE_DELAY);
  }

  setLead(seconds: number): void {
    this.settings.lead = seconds;
    this.schedule();
  }

  setAudioTrack(id: number): void {
    if (id === this.settings.audioTrack) return;
    this.settings.audioTrack = id;
    this.originalFeed?.reset();
    this.supersede(this.position() + SUPERSEDE_DELAY);
  }

  // ------------------------------------------------------------------- stats

  stats(): HostStats {
    const pos = this.position();
    const need = this.encIndex.coveredUntil(pos, this.counts);
    const uploadedTo = this.encIndex.coveredUntil(pos, this.countsUploaded);
    return {
      preset: this.preset,
      auto: this.settings.preset === "auto",
      encodeSpeed: this.encodeSpeed(),
      uploadBps: this.sendRate(),
      viewerLead: Math.max(0, uploadedTo - pos),
      pendingSeconds: Math.max(0, need - uploadedTo),
      complete: uploadedTo >= this.end - END_EPS,
    };
  }

  /** Movie time ranges that are on the server, for the progress bar. */
  uploadedRanges(): [number, number][] {
    return this.encIndex.ranges((frag) => this.uploaded.has(fragKey(frag)));
  }

  /** The server evicted fragments to stay within its cache limit. */
  onServerDrop(frags: [number, number][]): void {
    const pos = this.position();
    for (const [run, seq] of frags) {
      const key = fragKey({ run, seq });
      this.uploaded.delete(key);
      this.encCache.delete(run, seq);
    }
    const dropped = new Set(frags.map(([run, seq]) => fragKey({ run, seq })));
    for (const frag of this.encIndex.removeWhere((f) => dropped.has(fragKey(f)))) {
      // Do not encode further ahead than the server is able to keep.
      if (frag.start > pos) this.leadCap = Math.max(60, Math.min(this.leadCap, (frag.start - pos) * 0.8));
    }
  }

  // -------------------------------------------------------------- scheduling

  private readonly counts = (frag: FragMeta): boolean =>
    this.pendingFloor === null || frag.start < this.pendingFloor - EPS;

  private readonly countsUploaded = (frag: FragMeta): boolean =>
    this.counts(frag) && this.uploaded.has(fragKey(frag));

  private tick(): void {
    if (!this.running) return;
    const now = performance.now();
    if (this.uploading.size > 0) this.busyMs += now - this.lastTick;
    this.lastTick = now;
    this.samples.push({ at: now, bytes: this.uploadedBytes, busy: this.busyMs });
    while (this.samples.length > 2 && now - this.samples[0].at > 30_000) this.samples.shift();

    this.trim();
    this.schedule();
    this.pumpUploads();
    if (now - this.lastAutoCheck > AUTO_CHECK_MS) {
      this.lastAutoCheck = now;
      this.autoAdjust(now);
    }
  }

  /** Decides what the encoder should be doing right now. */
  private schedule(): void {
    if (!this.running) return;
    const pos = this.position();
    const end = this.end;
    const need = this.encIndex.coveredUntil(pos, this.counts);
    const uploadedTo = this.encIndex.coveredUntil(pos, this.countsUploaded);
    const lead = Math.min(this.settings.lead > 0 ? this.settings.lead : Infinity, this.leadCap);
    const limit = Math.min(end, pos + lead, uploadedTo + MAX_PENDING_SECONDS);

    const active = this.active;
    const preset = this.preset;
    const usable =
      active !== null &&
      !active.ended &&
      active.presetId === preset.id &&
      active.audioTrack === this.settings.audioTrack;
    // The run goes on if it is producing exactly what is needed next. A run that
    // was started for this spot a moment ago gets time to deliver its first
    // piece, and so does the run that is about to replace older encodes.
    const atFrontier = usable && Math.abs(need - active.frontier) < 0.05;
    const fresh =
      usable && performance.now() - active.startedAt < RUN_STARTUP_MS && need >= active.at - 0.05 && need < active.at + 6;
    const replacing = usable && active.floor && this.pendingFloor !== null;

    if (atFrontier || fresh || replacing) {
      this.encoder.setLimit(active.run, limit);
    } else if (need < end - END_EPS && need < limit - 0.25) {
      this.startRun(need, limit, preset);
    } else if (active && !active.ended) {
      this.encoder.setLimit(active.run, Math.min(limit, active.frontier)); // nothing to do for now
    }
  }

  private startRun(at: number, limit: number, preset: Preset): void {
    const run = Math.max(Date.now(), this.lastRunId + 1);
    this.lastRunId = run;
    const floor = this.pendingFloor !== null;
    this.active = {
      run,
      presetId: preset.id,
      audioTrack: this.settings.audioTrack,
      at,
      frontier: at,
      floor,
      startedAt: performance.now(),
      ended: false,
    };
    this.speedSamples = [];
    this.encoder.start({
      run,
      label: preset.label,
      floor,
      at,
      limit,
      video: { height: preset.height, bitrate: preset.videoBitrate, keyFrameInterval: KEYFRAME_INTERVAL },
      audioTrack: this.settings.audioTrack,
      audioCopy: false,
      audioBitrate: preset.audioBitrate,
    });
  }

  /**
   * From movie time `at` on, what was encoded so far is replaced by a new run
   * with the current settings. Pieces that were not sent yet are discarded.
   */
  private supersede(at: number): void {
    this.pendingFloor = at;
    for (const frag of this.encIndex.removeWhere((f) => f.start >= at - EPS && !this.uploaded.has(fragKey(f)))) {
      this.encCache.delete(frag.run, frag.seq);
      this.uploading.get(fragKey(frag))?.abort();
    }
    this.schedule();
  }

  private onEncodedRun(run: RunMeta, init: Uint8Array): void {
    if (run.id !== this.active?.run) return;
    this.encInits.set(run.id, init);
    this.encIndex.addRun(run);
    if (run.floor) this.pendingFloor = null; // the index applies the floor from now on
    if (this.settings.audioTrack !== null && !run.mime.includes(",")) {
      this.onNotice("Звук этой дорожки не удалось обработать: поток идёт без звука");
    }
  }

  private onEncodedFrag(frag: FragMeta, data: Uint8Array, workMs: number): void {
    const active = this.active;
    if (!active || frag.run !== active.run || !this.encIndex.run(frag.run)) return;
    this.encCache.put(frag.run, frag.seq, data);
    this.encIndex.addFrag(frag);
    active.frontier = frag.end;
    this.speedSamples.push({ work: workMs, media: frag.end });
    if (this.speedSamples.length > 12) this.speedSamples.shift();
    this.schedule();
    this.pumpUploads();
  }

  /** Frees memory: unsent pieces behind the playhead and, over budget, sent pieces far away. */
  private trim(): void {
    const pos = this.position();
    for (const frag of this.encIndex.removeWhere(
      (f) => f.end < pos - 1 && !this.uploaded.has(fragKey(f)) && !this.uploading.has(fragKey(f)),
    )) {
      this.encCache.delete(frag.run, frag.seq);
    }
    if (this.encCache.bytes <= ENCODED_CACHE_BYTES) return;
    const cached: FragMeta[] = [];
    for (const frag of this.encIndex.all()) {
      if (this.uploaded.has(fragKey(frag)) && this.encCache.has(frag.run, frag.seq)) cached.push(frag);
    }
    const distance = (f: FragMeta) => (f.end < pos ? pos - f.end : f.start - pos);
    cached.sort((a, b) => distance(b) - distance(a));
    for (const frag of cached) {
      if (this.encCache.bytes <= ENCODED_CACHE_BYTES * 0.85) break;
      this.encCache.delete(frag.run, frag.seq);
    }
  }

  // ------------------------------------------------------------------ upload

  private pumpUploads(): void {
    while (this.running && this.uploading.size < UPLOAD_CONCURRENCY) {
      const frag = this.nextToUpload();
      if (!frag) return;
      void this.upload(frag);
    }
  }

  /** The first piece, in playback order from the room position, that is not on the server yet. */
  private nextToUpload(): FragMeta | null {
    let x = this.position();
    for (;;) {
      const frag = this.encIndex.locate(x + EPS, this.counts);
      if (!frag || frag.end <= x) return null;
      const key = fragKey(frag);
      if (!this.uploaded.has(key) && !this.uploading.has(key) && this.encCache.has(frag.run, frag.seq)) return frag;
      x = frag.end;
    }
  }

  private async upload(frag: FragMeta): Promise<void> {
    const key = fragKey(frag);
    const controller = new AbortController();
    this.uploading.set(key, controller);
    try {
      await this.uploadInit(frag.run);
      const data = this.encCache.get(frag.run, frag.seq);
      if (!data || controller.signal.aborted) return;
      await api.putFragment(this.id, this.token, frag, data, controller.signal);
      this.uploaded.add(key);
      this.uploadedBytes += data.length;
    } catch (err) {
      if (controller.signal.aborted || !this.running) return;
      if (err instanceof ApiError && [403, 404, 410].includes(err.status)) {
        this.fatal("Сервер больше не принимает этот поток. Выберите файл заново.");
        return;
      }
      await sleep(UPLOAD_RETRY_MS);
    } finally {
      this.uploading.delete(key);
      this.pumpUploads();
    }
  }

  private uploadInit(run: number): Promise<void> {
    let pending = this.initUploads.get(run);
    if (!pending) {
      const meta = this.encIndex.run(run);
      const init = this.encInits.get(run);
      if (!meta || !init) return Promise.reject(new Error("run is gone"));
      pending = api.putInit(this.id, this.token, meta, init);
      pending.catch(() => this.initUploads.delete(run));
      this.initUploads.set(run, pending);
    }
    return pending;
  }

  // -------------------------------------------------------------------- auto

  private encodeSpeed(): number | null {
    const samples = this.speedSamples;
    if (samples.length < 3) return null;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const work = (last.work - first.work) / 1000;
    return work > 0.05 ? (last.media - first.media) / work : null;
  }

  /** What went out over the last seconds, in bit/s (less than the line can do when it has slack). */
  private sendRate(): number | null {
    const samples = this.samples;
    if (samples.length < 2) return null;
    const last = samples[samples.length - 1];
    const first = samples.find((s) => last.at - s.at <= 10_000) ?? last;
    const seconds = (last.at - first.at) / 1000;
    return seconds >= 2 ? ((last.bytes - first.bytes) * 8) / seconds : null;
  }

  /** Throughput over the last `windowMs`, counted only while uploads were running. */
  private uploadRate(windowMs: number): { bps: number; busyFraction: number } | null {
    const samples = this.samples;
    if (samples.length < 2) return null;
    const last = samples[samples.length - 1];
    const first = samples.find((s) => last.at - s.at <= windowMs) ?? last;
    const busy = last.busy - first.busy;
    if (busy < 2000) return null;
    return { bps: ((last.bytes - first.bytes) * 8000) / busy, busyFraction: busy / Math.max(1, last.at - first.at) };
  }

  private async pickPresetByUplink(): Promise<void> {
    const bps = await measureUplink();
    if (bps === null) return; // keep the default
    this.autoPreset = this.presets.find((p) => requiredUplink(p) <= bps) ?? this.presets[this.presets.length - 1];
  }

  /** In auto mode, steps the quality down when the uplink or the encoder cannot keep up. */
  private autoAdjust(now: number): void {
    if (this.settings.preset !== "auto" || now - this.lastAutoChange < AUTO_COOLDOWN_MS) return;
    const index = this.presets.findIndex((p) => p.id === this.autoPreset.id);
    if (index < 0 || index >= this.presets.length - 1) return;

    const pos = this.position();
    const uploadedTo = this.encIndex.coveredUntil(pos, this.countsUploaded);
    if (uploadedTo - pos > 10 || uploadedTo >= this.end - END_EPS) return; // viewers have enough

    const preset = this.autoPreset;
    const bitrate = preset.videoBitrate + preset.audioBitrate;
    const rate = this.uploadRate(AUTO_WINDOW_MS);
    const speed = this.encodeSpeed();
    const pending = this.encIndex.coveredUntil(pos, this.counts) - uploadedTo;

    let reason = "";
    if (rate && rate.busyFraction > 0.85 && rate.bps < bitrate * 1.15) reason = "канал не успевает";
    else if (speed !== null && speed < 1.15 && pending < 4) reason = "кодирование не успевает";
    if (!reason) return;

    this.lastAutoChange = now;
    this.autoPreset = this.presets[index + 1];
    this.onNotice(`Качество снижено до «${this.autoPreset.label}»: ${reason}`);
    this.supersede(uploadedTo);
  }

  private fatal(message: string): void {
    if (!this.running) return;
    this.running = false;
    window.clearInterval(this.timer);
    this.onFatal(message);
  }
}

/**
 * Uploads throwaway data for up to a few seconds and returns the speed in
 * bit/s, or null if it could not be measured.
 */
function measureUplink(): Promise<number | null> {
  return new Promise((resolve) => {
    const payload = new Uint8Array(PROBE_BYTES);
    for (let offset = 0; offset < payload.length; offset += 65536) {
      crypto.getRandomValues(payload.subarray(offset, Math.min(payload.length, offset + 65536)));
    }
    const xhr = new XMLHttpRequest();
    let firstAt = 0;
    let firstLoaded = 0;
    let lastAt = 0;
    let lastLoaded = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      xhr.abort();
      const seconds = (lastAt - firstAt) / 1000;
      // The first progress event is the baseline: it skips connection setup.
      resolve(seconds > 0.2 && lastLoaded > firstLoaded ? ((lastLoaded - firstLoaded) * 8) / seconds : null);
    };
    xhr.upload.onprogress = (event) => {
      const now = performance.now();
      if (!firstAt) {
        firstAt = now;
        firstLoaded = event.loaded;
      }
      lastAt = now;
      lastLoaded = event.loaded;
    };
    xhr.onloadend = finish;
    const timer = window.setTimeout(finish, PROBE_MAX_MS);
    xhr.open("POST", "/api/probe");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.send(payload);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
