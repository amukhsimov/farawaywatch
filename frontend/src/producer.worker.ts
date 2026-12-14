/**
 * Runs in a dedicated worker. Reads the chosen file straight from disk and turns
 * it into fragmented MP4 pieces starting at any requested position:
 *  - "copy" jobs repackage the original video (the host watches these locally);
 *  - "encode" jobs compress the video to H.264 at a given bitrate (sent to viewers).
 * Demuxing, decoding and encoding are done by Mediabunny on top of WebCodecs.
 */
import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  ConversionCanceledError,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  canEncodeAudio,
  canEncodeVideo,
  type ConversionAudioOptions,
  type ConversionVideoOptions,
  type InputAudioTrack,
  type InputVideoTrack,
} from "mediabunny";
import { parseVideoTiming, videoRange, type VideoTiming } from "./fmp4";
import { parseInit } from "./mp4";
import type { FileInfo, FromWorker, StartOptions, ToWorker } from "./types";

/** Seconds of output produced per step, so limits and cancellation are noticed quickly. */
const STEP_SECONDS = 4;

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
};

interface Job {
  run: number;
  limit: number;
  canceled: boolean;
  conversion: Conversion | null;
  wake: (() => void) | null;
}

let input: Input | null = null;
let videoTrack: InputVideoTrack | null = null;
let audioTracks: InputAudioTrack[] = [];
let audioEncoder: "aac" | "opus" | null = null;
let job: Job | null = null;
let generation = 0;
const registeredDecoders = new Set<string>();

ctx.onmessage = (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "open":
      void open(msg.file);
      break;
    case "start":
      void start(msg);
      break;
    case "limit":
      if (job && job.run === msg.run) {
        job.limit = msg.limit;
        job.wake?.();
      }
      break;
    case "stop":
      generation++;
      void cancel(job);
      job = null;
      break;
  }
};

async function open(file: File): Promise<void> {
  try {
    input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("В файле нет видеодорожки");
    videoTrack = video;
    audioTracks = await input.getAudioTracks();

    const stereo = { numberOfChannels: 2, sampleRate: 48000, bitrate: 128_000 };
    if (await canEncodeAudio("aac", stereo)) audioEncoder = "aac";
    else if (await canEncodeAudio("opus", stereo)) audioEncoder = "opus";

    const info: FileInfo = {
      duration: await video.computeDuration(),
      video: {
        codec: video.codec,
        codecString: await video.getCodecParameterString(),
        width: video.displayWidth,
        height: video.displayHeight,
        decodable: await video.canDecode(),
      },
      audio: await Promise.all(
        audioTracks.map(async (track) => ({
          id: track.id,
          codec: track.codec,
          codecString: await track.getCodecParameterString(),
          channels: track.numberOfChannels,
          sampleRate: track.sampleRate,
          language: track.languageCode,
          name: track.name,
          isDefault: track.disposition.default,
        })),
      ),
      canEncodeVideo: await canEncodeVideo("avc", { width: 1280, height: 720, bitrate: 2_500_000 }),
      audioEncoder,
    };
    ctx.postMessage({ type: "info", info });
  } catch (err) {
    ctx.postMessage({ type: "open-error", message: errorText(err) });
  }
}

async function cancel(target: Job | null): Promise<void> {
  if (!target) return;
  target.canceled = true;
  target.wake?.();
  try {
    await target.conversion?.cancel();
  } catch {
    /* already finished */
  }
}

async function start(opts: StartOptions): Promise<void> {
  const gen = ++generation;
  const previous = job;
  const current: Job = { run: opts.run, limit: opts.limit, canceled: false, conversion: null, wake: null };
  job = current;
  await cancel(previous);
  if (gen !== generation) return; // superseded while the previous job was winding down
  try {
    await produce(current, opts, () => gen !== generation || current.canceled);
  } catch (err) {
    if (current.canceled || gen !== generation || err instanceof ConversionCanceledError) return;
    ctx.postMessage({ type: "error", run: opts.run, message: errorText(err) });
  }
}

async function produce(current: Job, opts: StartOptions, stale: () => boolean): Promise<void> {
  if (!input || !videoTrack) throw new Error("Файл не открыт");
  const video = videoTrack;
  const audio = await pickAudio(opts);
  if (stale()) return;

  let ftyp: Uint8Array | null = null;
  let moof: Uint8Array | null = null;
  let timing: VideoTiming | null = null;
  let seq = 0;
  let workMs = 0;
  /** Movie time where the next fragment begins: the run start, then each fragment's end. */
  let nextStart = opts.at;
  const state: { failure: Error | null } = { failure: null };

  const format = new Mp4OutputFormat({
    fastStart: "fragmented",
    minimumFragmentDuration: 1,
    onFtyp: (data) => {
      ftyp = data.slice();
    },
    onMoov: (data) => {
      if (stale() || !ftyp) return;
      const init = concat(ftyp, data);
      const codecs = parseInit(init);
      timing = parseVideoTiming(init);
      if (!codecs?.video || !timing) {
        state.failure = new Error("Не удалось разобрать заголовок потока");
        return;
      }
      const mime = `video/mp4; codecs="${[codecs.video, codecs.audio].filter(Boolean).join(",")}"`;
      ctx.postMessage(
        {
          type: "run",
          run: { id: opts.run, start: opts.at, mime, label: opts.label, floor: opts.floor },
          init: init.buffer,
        },
        [init.buffer],
      );
    },
    onMoof: (data) => {
      moof = data.slice();
    },
    onMdat: (data) => {
      const head = moof;
      moof = null;
      if (stale() || !head || !timing) return;
      // Output timestamps are relative to the trim start; a copied stream may begin
      // before it (at the previous key frame), which shows up as a negative start.
      const range = videoRange(head, timing);
      if (!range) return; // audio-only tail at the very end of the file
      // Fragments tile the timeline without holes: each one starts where the
      // previous ended, even if its first frame is a little later.
      const start = nextStart;
      const end = opts.at + range.end;
      if (end <= start) return;
      nextStart = end;
      const bytes = concat(head, data);
      ctx.postMessage(
        { type: "frag", frag: { run: opts.run, seq: seq++, start, end, size: bytes.length }, data: bytes.buffer, workMs },
        [bytes.buffer],
      );
    },
  });

  // The bytes are taken from the callbacks above; the stream itself is discarded.
  const output = new Output({ format, target: new StreamTarget(new WritableStream({ write() {} })) });
  const conversion = await Conversion.init({
    input,
    output,
    tracks: "all",
    showWarnings: false,
    tags: {}, // no cover art or other metadata
    trim: { start: opts.at },
    video: (track) => (track.id === video.id ? videoOptions(opts, video) : { discard: true }),
    audio: (track) => (audio && track.id === audio.track.id ? audio.options : { discard: true }),
  });
  if (stale()) {
    await conversion.cancel();
    return;
  }
  current.conversion = conversion;
  const videoProblem = conversion.discardedTracks.find(({ track }) => track.id === video.id);
  if (!conversion.isValid || videoProblem) {
    const reason = videoProblem?.reason ?? conversion.discardedTracks[0]?.reason ?? "unknown";
    throw new Error(`Браузер не может обработать видео этого файла (${reason.replace(/_/g, " ")})`);
  }

  let reached = 0;
  for (;;) {
    if (stale()) return;
    if (state.failure) throw state.failure;
    const target = Math.min(current.limit - opts.at, reached + STEP_SECONDS);
    if (target <= reached + 0.01) {
      await new Promise<void>((resolve) => (current.wake = resolve));
      current.wake = null;
      continue;
    }
    const startedAt = performance.now();
    await conversion.execute({ until: target });
    workMs += performance.now() - startedAt;
    if (stale()) return;
    if (conversion.state === "done") {
      if (state.failure) throw state.failure;
      ctx.postMessage({ type: "end", run: opts.run });
      return;
    }
    reached = target;
  }
}

function videoOptions(opts: StartOptions, track: InputVideoTrack): ConversionVideoOptions {
  if (!opts.video) return {};
  const height = even(Math.min(opts.video.height, track.displayHeight));
  const width = even((track.displayWidth * height) / track.displayHeight);
  return {
    codec: "avc",
    width,
    height,
    fit: "fill",
    quality: new Quality({ bitrate: opts.video.bitrate, bitrateMode: "variable" }),
    keyFrameInterval: opts.video.keyFrameInterval,
    forceTranscode: true,
  };
}

/** The audio track to include and how, or null to produce video only. */
async function pickAudio(
  opts: StartOptions,
): Promise<{ track: InputAudioTrack; options: ConversionAudioOptions } | null> {
  const track = audioTracks.find((t) => t.id === opts.audioTrack);
  if (!track) return null;
  if (opts.audioCopy) return { track, options: {} };
  if (!audioEncoder) return null;
  if (!(await track.canDecode())) {
    await registerDecoder(track.codec);
    if (!(await track.canDecode())) return null;
  }
  return {
    track,
    options: {
      codec: audioEncoder,
      numberOfChannels: 2,
      sampleRate: 48000,
      quality: new Quality({ bitrate: opts.audioBitrate }),
      forceTranscode: true,
    },
  };
}

/** Loads a WASM decoder for audio codecs browsers do not ship (Dolby Digital, DTS). */
async function registerDecoder(codec: string | null): Promise<void> {
  try {
    if ((codec === "ac3" || codec === "eac3") && !registeredDecoders.has("ac3")) {
      registeredDecoders.add("ac3");
      (await import("@mediabunny/ac3")).registerAc3Decoder();
    } else if (codec === "dts" && !registeredDecoders.has("dts")) {
      registeredDecoders.add("dts");
      (await import("@mediabunny/dts")).registerDtsDecoder();
    }
  } catch (err) {
    console.warn("Could not load an audio decoder", err);
  }
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
