export interface AudioTrack {
  index: number;
  codec: string;
  channels: number | null;
  language: string | null;
  title: string | null;
  default: boolean;
  browser_playable: boolean;
}

export interface MediaInfo {
  duration: number;
  container: string | null;
  bit_rate: number | null;
  video: {
    index: number;
    codec: string | null;
    profile: string | null;
    width: number | null;
    height: number | null;
    pix_fmt: string | null;
  };
  audio: AudioTrack[];
  default_audio: number | null;
}

export interface MediaPublic {
  id: string;
  name: string;
  size: number;
  chunk_size: number;
  n_chunks: number;
  received: number;
  complete: boolean;
  info: MediaInfo | null;
  error: string | null;
  uploader_online?: boolean;
  ranges?: [number, number][];
}

export interface MemberPublic {
  id: string;
  name: string;
  joined: boolean;
  ready: boolean;
  stalled: boolean;
  uploading: boolean;
}

export interface RoomSnapshot {
  id: string;
  media: MediaPublic | null;
  members: MemberPublic[];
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

export const api = {
  config: () => fetch("/api/config").then((r) => parse<{ password_required: boolean }>(r)),

  createRoom: (password: string) =>
    postJson("/api/rooms", { password }).then((r) => parse<{ id: string }>(r)),

  getRoom: (roomId: string) =>
    fetch(`/api/rooms/${encodeURIComponent(roomId)}`).then((r) => parse<RoomSnapshot>(r)),

  createMedia: (roomId: string, name: string, size: number) =>
    postJson(`/api/rooms/${encodeURIComponent(roomId)}/media`, { name, size }).then((r) =>
      parse<{ media: MediaPublic; upload_token: string }>(r),
    ),

  resume: (mediaId: string, token: string, size: number, headSha256: string) =>
    postJson(`/api/media/${encodeURIComponent(mediaId)}/resume`, {
      token,
      size,
      head_sha256: headSha256,
    }).then((r) => parse<{ ok: boolean; reason?: string; ranges?: [number, number][] }>(r)),

  async putChunk(mediaId: string, index: number, token: string, body: Blob, signal: AbortSignal) {
    const resp = await fetch(`/api/media/${encodeURIComponent(mediaId)}/chunks/${index}`, {
      method: "PUT",
      headers: { "X-Upload-Token": token, "Content-Type": "application/octet-stream" },
      body,
      signal,
    });
    return parse<{ received: number; n_chunks: number }>(resp);
  },

  streamUrl(roomId: string, mediaId: string, t: number, audio: number | null, transcodeVideo: boolean) {
    const params = new URLSearchParams({ media: mediaId, t: t.toFixed(3) });
    if (audio !== null) params.set("audio", String(audio));
    if (transcodeVideo) params.set("vt", "1");
    return `/api/rooms/${encodeURIComponent(roomId)}/stream?${params}`;
  },
};
