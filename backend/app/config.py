"""Runtime settings, read once from environment variables."""

from __future__ import annotations

import os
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
    # Rooms without members for this long are deleted together with their cached stream.
    room_ttl_hours: float
    # If set, creating a room requires this password. Joining via link never does.
    room_password: str
    # Upper bound for the compressed fragments kept per movie. When it is
    # exceeded, the parts furthest behind the playback position are dropped.
    max_cache_bytes: int
    # Largest accepted fragment / init segment (a fragment is ~2 s of video).
    max_fragment_bytes: int


def load_settings() -> Settings:
    return Settings(
        data_dir=Path(_env_str("DATA_DIR", "./data")).resolve(),
        static_dir=Path(_env_str("STATIC_DIR", "../frontend/dist")).resolve(),
        port=_env_int("PORT", 8000),
        room_ttl_hours=_env_float("ROOM_TTL_HOURS", 72),
        room_password=_env_str("ROOM_PASSWORD", ""),
        max_cache_bytes=int(_env_float("MAX_CACHE_GB", 8) * 1024**3),
        max_fragment_bytes=int(_env_float("MAX_FRAGMENT_MB", 32) * 1024 * 1024),
    )


settings = load_settings()
