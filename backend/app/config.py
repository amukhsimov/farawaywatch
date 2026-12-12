"""Runtime settings, read once from environment variables."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass
from pathlib import Path


def _env_str(name: str, default: str) -> str:
    value = os.environ.get(name)
    return value if value not in (None, "") else default


def _env_int(name: str, default: int) -> int:
    value = os.environ.get(name)
    return int(value) if value not in (None, "") else default


def _env_float(name: str, default: float) -> float:
    value = os.environ.get(name)
    return float(value) if value not in (None, "") else default


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    static_dir: Path
    port: int
    # Size of one upload chunk. Smaller chunks make seeks into not-yet-uploaded
    # parts of the file faster, larger chunks reduce request overhead.
    chunk_size: int
    max_upload_bytes: int
    # Rooms without members for this long are deleted together with their media.
    room_ttl_hours: float
    # If set, creating a room requires this password. Joining via link never does.
    room_password: str
    # ffmpeg/ffprobe read the partially uploaded file through this loopback URL.
    internal_base_url: str
    internal_key: str
    # Codec used when the source audio cannot be played by browsers (AC-3, DTS, ...).
    audio_codec: str
    audio_bitrate: str
    ffmpeg_bin: str
    ffprobe_bin: str


def load_settings() -> Settings:
    port = _env_int("PORT", 8000)
    audio_codec = _env_str("AUDIO_CODEC", "aac").lower()
    if audio_codec not in ("aac", "opus"):
        raise ValueError("AUDIO_CODEC must be 'aac' or 'opus'")
    return Settings(
        data_dir=Path(_env_str("DATA_DIR", "./data")).resolve(),
        static_dir=Path(_env_str("STATIC_DIR", "../frontend/dist")).resolve(),
        port=port,
        chunk_size=int(_env_float("CHUNK_SIZE_MB", 1) * 1024 * 1024),
        max_upload_bytes=int(_env_float("MAX_UPLOAD_GB", 60) * 1024**3),
        room_ttl_hours=_env_float("ROOM_TTL_HOURS", 72),
        room_password=_env_str("ROOM_PASSWORD", ""),
        internal_base_url=_env_str("INTERNAL_BASE_URL", f"http://127.0.0.1:{port}"),
        internal_key=_env_str("INTERNAL_KEY", secrets.token_urlsafe(24)),
        audio_codec=audio_codec,
        audio_bitrate=_env_str("AUDIO_BITRATE", "192k"),
        ffmpeg_bin=_env_str("FFMPEG_BIN", "ffmpeg"),
        ffprobe_bin=_env_str("FFPROBE_BIN", "ffprobe"),
    )


settings = load_settings()
