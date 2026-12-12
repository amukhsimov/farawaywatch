/**
 * Minimal MP4 init-segment parser: finds the `moov` box at the start of a
 * fragmented MP4 stream and builds RFC 6381 codec strings for
 * MediaSource.addSourceBuffer(). Only the sample entries ffmpeg produces for
 * this app are handled (H.264, HEVC, AV1, VP9, AAC/MP3, Opus, FLAC, AC-3).
 */

export interface InitInfo {
  /** Byte length of ftyp + moov (the init segment). */
  initEnd: number;
  video: string | null;
  audio: string | null;
}

interface Box {
  type: string;
  start: number;
  payload: number;
  end: number;
}

function* boxes(buf: Uint8Array, start: number, end: number): Generator<Box> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = start;
  while (off + 8 <= end) {
    let size = view.getUint32(off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      size = Number(view.getBigUint64(off + 8));
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header) return;
    yield { type, start: off, payload: off + header, end: off + size };
    off += size;
  }
}

function child(buf: Uint8Array, parent: Box, type: string): Box | null {
  for (const box of boxes(buf, parent.payload, Math.min(parent.end, buf.length))) {
    if (box.type === type) return box;
  }
  return null;
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Returns null until the complete moov box has been received. */
export function parseInit(buf: Uint8Array): InitInfo | null {
  for (const box of boxes(buf, 0, buf.length)) {
    if (box.end > buf.length) return null;
    if (box.type !== "moov") continue;
    const info: InitInfo = { initEnd: box.end, video: null, audio: null };
    for (const trak of boxes(buf, box.payload, box.end)) {
      if (trak.type !== "trak") continue;
      const entry = sampleEntry(buf, trak);
      if (!entry) continue;
      const codec = codecString(buf, entry);
      if (!codec) continue;
      if (codec.kind === "video") info.video = codec.value;
      else info.audio = codec.value;
    }
    return info;
  }
  return null;
}

function sampleEntry(buf: Uint8Array, trak: Box): Box | null {
  const mdia = child(buf, trak, "mdia");
  const minf = mdia && child(buf, mdia, "minf");
  const stbl = minf && child(buf, minf, "stbl");
  const stsd = stbl && child(buf, stbl, "stsd");
  if (!stsd) return null;
  // stsd: version/flags (4) + entry_count (4), then the sample entries.
  for (const entry of boxes(buf, stsd.payload + 8, stsd.end)) return entry;
  return null;
}

type Codec = { kind: "video" | "audio"; value: string };

const VIDEO_ENTRY_HEADER = 78; // SampleEntry (8) + VisualSampleEntry fields (70)
const AUDIO_ENTRY_HEADER = 28; // SampleEntry (8) + AudioSampleEntry v0 fields (20)

function codecString(buf: Uint8Array, entry: Box): Codec | null {
  const videoChildren = { ...entry, payload: entry.payload + VIDEO_ENTRY_HEADER };
  const audioChildren = { ...entry, payload: entry.payload + AUDIO_ENTRY_HEADER };
  switch (entry.type) {
    case "avc1":
    case "avc3": {
      const avcC = child(buf, videoChildren, "avcC");
      if (!avcC) return { kind: "video", value: entry.type };
      const p = avcC.payload;
      return { kind: "video", value: `${entry.type}.${hex2(buf[p + 1])}${hex2(buf[p + 2])}${hex2(buf[p + 3])}` };
    }
    case "hvc1":
    case "hev1": {
      const hvcC = child(buf, videoChildren, "hvcC");
      return { kind: "video", value: hvcC ? hevcString(buf, hvcC.payload, entry.type) : entry.type };
    }
    case "av01": {
      const av1C = child(buf, videoChildren, "av1C");
      if (!av1C) return { kind: "video", value: "av01" };
      const p = av1C.payload;
      const profile = buf[p + 1] >> 5;
      const level = buf[p + 1] & 0x1f;
      const tier = (buf[p + 2] >> 7) & 1;
      const highBitdepth = (buf[p + 2] >> 6) & 1;
      const twelveBit = (buf[p + 2] >> 5) & 1;
      const depth = highBitdepth ? (twelveBit ? 12 : 10) : 8;
      return { kind: "video", value: `av01.${profile}.${pad2(level)}${tier ? "H" : "M"}.${pad2(depth)}` };
    }
    case "vp09": {
      const vpcC = child(buf, videoChildren, "vpcC");
      if (!vpcC) return { kind: "video", value: "vp09" };
      const p = vpcC.payload + 4; // FullBox version/flags
      return { kind: "video", value: `vp09.${pad2(buf[p])}.${pad2(buf[p + 1])}.${pad2(buf[p + 2] >> 4)}` };
    }
    case "mp4a": {
      const esds = child(buf, audioChildren, "esds");
      return { kind: "audio", value: esds ? mp4aString(buf, esds) : "mp4a.40.2" };
    }
    case "Opus":
      return { kind: "audio", value: "opus" };
    case "fLaC":
      return { kind: "audio", value: "flac" };
    case "ac-3":
      return { kind: "audio", value: "ac-3" };
    case "ec-3":
      return { kind: "audio", value: "ec-3" };
    default:
      return null;
  }
}

/** ISO/IEC 14496-15 Annex E codec string for HEVC. */
function hevcString(buf: Uint8Array, p: number, type: string): string {
  const profileSpace = buf[p + 1] >> 6;
  const tier = (buf[p + 1] >> 5) & 1;
  const profileIdc = buf[p + 1] & 0x1f;
  let compat = ((buf[p + 2] << 24) | (buf[p + 3] << 16) | (buf[p + 4] << 8) | buf[p + 5]) >>> 0;
  let reversed = 0;
  for (let i = 0; i < 32; i++) {
    reversed = ((reversed << 1) | (compat & 1)) >>> 0;
    compat >>>= 1;
  }
  const level = buf[p + 12];
  const constraints = Array.from(buf.subarray(p + 6, p + 12));
  while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
  let value = `${type}.${["", "A", "B", "C"][profileSpace]}${profileIdc}.${reversed.toString(16).toUpperCase()}.${tier ? "H" : "L"}${level}`;
  for (const byte of constraints) value += `.${hex2(byte).toUpperCase()}`;
  return value;
}

/** Reads objectTypeIndication and the AAC audio object type from an esds box. */
function mp4aString(buf: Uint8Array, esds: Box): string {
  let off = esds.payload + 4; // FullBox version/flags
  const end = esds.end;

  const readDescriptor = (at: number) => {
    const tag = buf[at];
    let size = 0;
    let pos = at + 1;
    for (let i = 0; i < 4 && pos < end; i++) {
      const byte = buf[pos++];
      size = (size << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return { tag, start: pos, end: Math.min(end, pos + size) };
  };

  const es = readDescriptor(off);
  if (es.tag !== 0x03) return "mp4a.40.2";
  off = es.start + 2; // ES_ID
  const flags = buf[off++];
  if (flags & 0x80) off += 2; // streamDependenceFlag
  if (flags & 0x40) off += 1 + buf[off]; // URL_Flag
  if (flags & 0x20) off += 2; // OCRstreamFlag

  const dcd = readDescriptor(off);
  if (dcd.tag !== 0x04) return "mp4a.40.2";
  const objectType = buf[dcd.start];
  if (objectType !== 0x40) return `mp4a.${hex2(objectType).toUpperCase()}`;

  const dsi = readDescriptor(dcd.start + 13);
  if (dsi.tag !== 0x05) return "mp4a.40.2";
  let audioObjectType = buf[dsi.start] >> 3;
  if (audioObjectType === 31) {
    audioObjectType = 32 + (((buf[dsi.start] & 0x07) << 3) | (buf[dsi.start + 1] >> 5));
  }
  return `mp4a.40.${audioObjectType}`;
}
