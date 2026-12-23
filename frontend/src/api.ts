import type { RunPublic } from "./sources";
import type { FragMeta, RunMeta } from "./types";

export interface MediaPublic {
  id: string;
  name: string;
  size: number;
  duration: number;
  video: { width: number; height: number; codec: string };
  cached_bytes: number;
  host_online?: boolean;
  runs: RunPublic[];
}

export interface MemberPublic {
  id: string;
  name: string;
  joined: boolean;
  ready: boolean;
  stalled: boolean;
  host: boolean;
}

export interface RoomSettings {
  /** Seconds every member must have buffered before playback starts. */
  ready_ahead: number;
}

/** A YouTube video the room plays; every member loads it from YouTube directly. */
export interface YouTubePublic {
  video_id: string;
  /** Seconds; 0 until some member's player has reported it. */
  duration: number;
}

export interface RoomSnapshot {
  id: string;
  /** A movie shared from a member's computer... */
  media: MediaPublic | null;
  /** ...or a YouTube video. At most one of the two is set. */
  youtube: YouTubePublic | null;
  members: MemberPublic[];
  settings: RoomSettings;
}

export interface Playback {
  seq: number;
  intent_playing: boolean;
  paused: boolean;
  position: number;
  updated_at: number;
  waiting_for: string[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function parse<T>(resp: Response): Promise<T> {
  if (!resp.ok) {
    let message = `Ошибка сервера (${resp.status})`;
    try {
      const body = await resp.json();
      if (typeof body?.detail === "string") message = body.detail;
    } catch {
      /* not JSON */
    }
    throw new ApiError(message, resp.status);
  }
  return (await resp.json()) as T;
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const mediaUrl = (mediaId: string) => `/api/media/${encodeURIComponent(mediaId)}`;

export const api = {
  config: () => fetch("/api/config").then((r) => parse<{ password_required: boolean }>(r)),

  createRoom: (password: string) =>
    postJson("/api/rooms", { password }).then((r) => parse<{ id: string }>(r)),

  getRoom: (roomId: string) =>
    fetch(`/api/rooms/${encodeURIComponent(roomId)}`).then((r) => parse<RoomSnapshot>(r)),

  /** Announces the movie that is about to be shared; the file itself stays on this computer. */
  createMedia: (
    roomId: string,
    body: { name: string; size: number; duration: number; video: { width: number; height: number; codec: string } },
  ) =>
    postJson(`/api/rooms/${encodeURIComponent(roomId)}/media`, body).then((r) =>
      parse<{ media: MediaPublic; host_token: string }>(r),
    ),

  /** Makes the room play a YouTube video instead of whatever it played before. */
  setYouTube: (roomId: string, videoId: string) =>
    postJson(`/api/rooms/${encodeURIComponent(roomId)}/youtube`, { video_id: videoId }).then((r) =>
      parse<RoomSnapshot>(r),
    ),

  async putInit(mediaId: string, token: string, run: RunMeta, body: Uint8Array): Promise<void> {
    const params = new URLSearchParams({
      start: String(run.start),
      mime: run.mime,
      label: run.label,
      floor: run.floor ? "1" : "0",
    });
    const resp = await fetch(`${mediaUrl(mediaId)}/runs/${run.id}/init?${params}`, {
      method: "PUT",
      headers: { "X-Host-Token": token, "Content-Type": "application/octet-stream" },
      body: body as BodyInit,
    });
    await parse<{ ok: boolean }>(resp);
  },

  async putFragment(
    mediaId: string,
    token: string,
    frag: FragMeta,
    body: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> {
    const params = new URLSearchParams({ start: String(frag.start), end: String(frag.end) });
    const resp = await fetch(`${mediaUrl(mediaId)}/runs/${frag.run}/frags/${frag.seq}?${params}`, {
      method: "PUT",
      headers: { "X-Host-Token": token, "Content-Type": "application/octet-stream" },
      body: body as BodyInit,
      signal,
    });
    await parse<{ ok: boolean }>(resp);
  },
};
