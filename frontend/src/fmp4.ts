/**
 * Timing information from fragmented MP4, used to learn which part of the
 * movie a freshly produced fragment covers.
 */

interface Box {
  type: string;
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
    if (size < header || off + size > end) return;
    yield { type, payload: off + header, end: off + size };
    off += size;
  }
}

function child(buf: Uint8Array, parent: Box, type: string): Box | null {
  for (const box of boxes(buf, parent.payload, parent.end)) {
    if (box.type === type) return box;
  }
  return null;
}

export interface VideoTiming {
  trackId: number;
  timescale: number;
  /**
   * Seconds to subtract from a media timestamp to get the presentation time,
   * as described by the track's edit list (browsers apply it too).
   */
  editOffset: number;
}

/** Reads the video track's timescale and edit list from an init segment (ftyp + moov). */
export function parseVideoTiming(init: Uint8Array): VideoTiming | null {
  const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
  for (const moov of boxes(init, 0, init.length)) {
    if (moov.type !== "moov") continue;
    const mvhd = child(init, moov, "mvhd");
    const movieTimescale = mvhd ? view.getUint32(mvhd.payload + (init[mvhd.payload] === 1 ? 20 : 12)) : 1000;

    for (const trak of boxes(init, moov.payload, moov.end)) {
      if (trak.type !== "trak") continue;
      const tkhd = child(init, trak, "tkhd");
      const mdia = child(init, trak, "mdia");
      const mdhd = mdia && child(init, mdia, "mdhd");
      const hdlr = mdia && child(init, mdia, "hdlr");
      if (!tkhd || !mdhd || !hdlr) continue;
      const handler = String.fromCharCode(...init.subarray(hdlr.payload + 8, hdlr.payload + 12));
      if (handler !== "vide") continue;

      const trackId = view.getUint32(tkhd.payload + (init[tkhd.payload] === 1 ? 20 : 12));
      const timescale = view.getUint32(mdhd.payload + (init[mdhd.payload] === 1 ? 20 : 12));

      let editOffset = 0;
      const edts = child(init, trak, "edts");
      const elst = edts && child(init, edts, "elst");
      if (elst) {
        const version = init[elst.payload];
        const count = view.getUint32(elst.payload + 4);
        let p = elst.payload + 8;
        let delay = 0; // empty edits push the media later
        for (let i = 0; i < count; i++) {
          const duration = version === 1 ? Number(view.getBigUint64(p)) : view.getUint32(p);
          const mediaTime = version === 1 ? Number(view.getBigInt64(p + 8)) : view.getInt32(p + 4);
          p += version === 1 ? 20 : 12;
          if (mediaTime < 0) {
            delay += duration / movieTimescale;
          } else {
            editOffset = mediaTime / timescale - delay;
            break;
          }
        }
      }
      return { trackId, timescale, editOffset };
    }
  }
  return null;
}

/**
 * Presentation time range (seconds, in the stream's own timeline) of the video
 * samples in a moof box, or null if the fragment carries no video.
 */
export function videoRange(moof: Uint8Array, timing: VideoTiming): { start: number; end: number } | null {
  const view = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
  for (const top of boxes(moof, 0, moof.length)) {
    if (top.type !== "moof") continue;
    for (const traf of boxes(moof, top.payload, top.end)) {
      if (traf.type !== "traf") continue;
      let trackId = 0;
      let defaultDuration = 0;
      let dts = 0;
      let minPts = Infinity;
      let maxEnd = -Infinity;
      for (const box of boxes(moof, traf.payload, traf.end)) {
        if (box.type === "tfhd") {
          const flags = view.getUint32(box.payload) & 0xffffff;
          trackId = view.getUint32(box.payload + 4);
          let p = box.payload + 8;
          if (flags & 0x1) p += 8; // base-data-offset
          if (flags & 0x2) p += 4; // sample-description-index
          if (flags & 0x8) defaultDuration = view.getUint32(p);
        } else if (box.type === "tfdt") {
          dts = moof[box.payload] === 1 ? Number(view.getBigUint64(box.payload + 4)) : view.getUint32(box.payload + 4);
        } else if (box.type === "trun") {
          const version = moof[box.payload];
          const flags = view.getUint32(box.payload) & 0xffffff;
          const count = view.getUint32(box.payload + 4);
          let p = box.payload + 8;
          if (flags & 0x1) p += 4; // data-offset
          if (flags & 0x4) p += 4; // first-sample-flags
          for (let i = 0; i < count; i++) {
            let duration = defaultDuration;
            let offset = 0;
            if (flags & 0x100) {
              duration = view.getUint32(p);
              p += 4;
            }
            if (flags & 0x200) p += 4; // sample-size
            if (flags & 0x400) p += 4; // sample-flags
            if (flags & 0x800) {
              offset = version === 1 ? view.getInt32(p) : view.getUint32(p);
              p += 4;
            }
            minPts = Math.min(minPts, dts + offset);
            maxEnd = Math.max(maxEnd, dts + offset + duration);
            dts += duration;
          }
        }
      }
      if (trackId === timing.trackId && maxEnd > minPts) {
        return {
          start: minPts / timing.timescale - timing.editOffset,
          end: maxEnd / timing.timescale - timing.editOffset,
        };
      }
    }
  }
  return null;
}
