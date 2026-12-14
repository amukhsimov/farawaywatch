/** One continuous piece of stream: fixed codec settings, consecutive fragments. */
export interface RunMeta {
  id: number;
  /** Movie time (s) where the run starts; also the MSE timestampOffset of its fragments. */
  start: number;
  /** Full MIME type with codecs, as needed by MediaSource. */
  mime: string;
  label: string;
  /**
   * True when this run replaces older runs from its start onwards (the host
   * changed the quality): for later times only this and newer runs are used.
   */
  floor: boolean;
}

/** One fragment (moof + mdat) and the movie time range its video covers. */
export interface FragMeta {
  run: number;
  seq: number;
  start: number;
  end: number;
  size: number;
}

export interface AudioTrackInfo {
  id: number;
  codec: string | null;
  codecString: string | null;
  channels: number;
  sampleRate: number;
  language: string;
  name: string | null;
  isDefault: boolean;
}

/** What the producer worker found in the chosen file. */
export interface FileInfo {
  /** End of the video track in seconds; used as the length of the movie. */
  duration: number;
  video: {
    codec: string | null;
    codecString: string | null;
    width: number;
    height: number;
    decodable: boolean;
  };
  audio: AudioTrackInfo[];
  /** Whether this browser can encode H.264 at all. */
  canEncodeVideo: boolean;
  /** Audio codec used when audio has to be re-encoded, null if none can be encoded. */
  audioEncoder: "aac" | "opus" | null;
}

export interface Preset {
  id: string;
  label: string;
  /** Output height; never upscaled above the source. */
  height: number;
  videoBitrate: number;
  audioBitrate: number;
}

/** Ordered from best to cheapest. */
export const PRESETS: Preset[] = [
  { id: "1080p-high", label: "1080p высокое", height: 1080, videoBitrate: 5_000_000, audioBitrate: 160_000 },
  { id: "1080p", label: "1080p", height: 1080, videoBitrate: 3_500_000, audioBitrate: 128_000 },
  { id: "720p", label: "720p", height: 720, videoBitrate: 2_500_000, audioBitrate: 128_000 },
  { id: "720p-eco", label: "720p эконом", height: 720, videoBitrate: 1_500_000, audioBitrate: 96_000 },
  { id: "480p", label: "480p", height: 480, videoBitrate: 1_000_000, audioBitrate: 96_000 },
];

/** Upload speed needed to send a preset with headroom, in bit/s. */
export function requiredUplink(preset: Preset): number {
  return (preset.videoBitrate + preset.audioBitrate) * 1.5;
}

// ------------------------------------------------------------ worker protocol

export interface VideoEncodeOptions {
  height: number;
  bitrate: number;
  /** Seconds between key frames; every fragment starts with one. */
  keyFrameInterval: number;
}

export interface StartOptions {
  run: number;
  label: string;
  floor: boolean;
  /** Movie time to start at. */
  at: number;
  /** Produce fragments until their start reaches this movie time, then wait. */
  limit: number;
  /** null = copy the video track as is. */
  video: VideoEncodeOptions | null;
  audioTrack: number | null;
  /** Copy the audio track as is instead of re-encoding it to stereo. */
  audioCopy: boolean;
  audioBitrate: number;
}

export type ToWorker =
  | { type: "open"; file: File }
  | ({ type: "start" } & StartOptions)
  | { type: "limit"; run: number; limit: number }
  | { type: "stop" };

export type FromWorker =
  | { type: "info"; info: FileInfo }
  | { type: "open-error"; message: string }
  | { type: "run"; run: RunMeta; init: ArrayBuffer }
  | { type: "frag"; frag: FragMeta; data: ArrayBuffer; workMs: number }
  | { type: "end"; run: number }
  | { type: "error"; run: number; message: string };
