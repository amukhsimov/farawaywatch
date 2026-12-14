"""Cache of the compressed stream.

The host's browser encodes the movie into short fragmented-MP4 pieces and
uploads them while the room is watching. A *run* is one continuous encoding
session: it starts at some position of the movie, has fixed encoder settings
and consists of one init segment plus consecutive fragments. Seeking to a part
that is not encoded yet, or changing the quality, starts a new run.

Nothing here understands video. The server stores bytes on disk and remembers
which time range of the movie each fragment covers; the index lives in memory
and is rebuilt by the host after a server restart.
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import time
from dataclasses import dataclass
from pathlib import Path

from .utils import new_id, new_token

log = logging.getLogger(__name__)

# Fragments this close to the playback position are never evicted.
KEEP_BEHIND = 120.0
KEEP_AHEAD = 600.0


@dataclass
class Fragment:
    seq: int
    start: float
    end: float
    size: int


class Run:
    def __init__(self, run_id: int, start: float, mime: str, label: str, floor: bool) -> None:
        self.id = run_id
        self.start = start
        self.mime = mime
        self.label = label
        # A floor run replaces older runs from its start onwards (quality change).
        self.floor = floor
        self.frags: dict[int, Fragment] = {}

    def meta(self) -> dict:
        return {
            "id": self.id,
            "start": self.start,
            "mime": self.mime,
            "label": self.label,
            "floor": self.floor,
        }

    def public(self) -> dict:
        frags = [[f.seq, f.start, f.end, f.size] for _, f in sorted(self.frags.items())]
        return {**self.meta(), "frags": frags}


class Media:
    def __init__(
        self, directory: Path, room_id: str, name: str, size: int, duration: float, video: dict
    ) -> None:
        self.id = new_id()
        self.dir = directory / self.id
        self.room_id = room_id
        self.name = name
        self.size = size
        self.duration = duration
        self.video = video
        self.host_token = new_token()
        self.created_at = time.time()
        self.runs: dict[int, Run] = {}
        self.total_bytes = 0
        self.deleted = False

    def public(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "size": self.size,
            "duration": self.duration,
            "video": self.video,
            "cached_bytes": self.total_bytes,
            "runs": [run.public() for _, run in sorted(self.runs.items())],
        }

    def init_path(self, run_id: int) -> Path:
        return self.dir / str(run_id) / "init.mp4"

    def fragment_path(self, run_id: int, seq: int) -> Path:
        return self.dir / str(run_id) / f"{seq}.m4s"


class MediaStore:
    def __init__(self, root: Path, max_cache_bytes: int) -> None:
        self.root = root
        self.max_cache_bytes = max_cache_bytes
        self.items: dict[str, Media] = {}

    def reset(self) -> None:
        """Remove leftovers of a previous process; their index is gone."""
        shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)

    def create(self, room_id: str, name: str, size: int, duration: float, video: dict) -> Media:
        media = Media(self.root, room_id, name, size, duration, video)
        media.dir.mkdir(parents=True)
        self.items[media.id] = media
        return media

    def get(self, media_id: str) -> Media | None:
        return self.items.get(media_id)

    async def delete(self, media_id: str) -> None:
        media = self.items.pop(media_id, None)
        if media is None:
            return
        media.deleted = True
        await asyncio.to_thread(shutil.rmtree, media.dir, True)

    async def put_init(
        self, media: Media, run_id: int, start: float, mime: str, label: str, floor: bool, data: bytes
    ) -> tuple[Run, bool]:
        """Store the init segment of a run. Returns the run and whether it is new."""
        existing = media.runs.get(run_id)
        if existing is not None:
            return existing, False
        path = media.init_path(run_id)
        await asyncio.to_thread(_write, path, data)
        if media.deleted:
            raise FileNotFoundError("media was deleted")
        run = Run(run_id, start, mime, label, floor)
        media.runs[run_id] = run
        media.total_bytes += len(data)
        return run, True

    async def put_fragment(
        self, media: Media, run: Run, seq: int, start: float, end: float, data: bytes
    ) -> tuple[Fragment, bool]:
        """Store one fragment. Returns it and whether it is new."""
        existing = run.frags.get(seq)
        if existing is not None:
            return existing, False
        await asyncio.to_thread(_write, media.fragment_path(run.id, seq), data)
        if media.deleted:
            raise FileNotFoundError("media was deleted")
        frag = Fragment(seq, start, end, len(data))
        run.frags[seq] = frag
        media.total_bytes += frag.size
        return frag, True

    async def evict(self, media: Media, position: float) -> list[tuple[int, int]]:
        """Drop fragments far from `position` until the cache fits. Returns (run, seq) pairs."""
        if media.total_bytes <= self.max_cache_bytes:
            return []
        target = self.max_cache_bytes * 0.9
        candidates: list[tuple[float, int, Fragment]] = []
        for run in media.runs.values():
            for frag in run.frags.values():
                if frag.end < position - KEEP_BEHIND:
                    candidates.append((position - frag.end, run.id, frag))
                elif frag.start > position + KEEP_AHEAD:
                    candidates.append((frag.start - position, run.id, frag))
        candidates.sort(key=lambda item: item[0], reverse=True)

        dropped: list[tuple[int, int]] = []
        paths: list[Path] = []
        for _, run_id, frag in candidates:
            if media.total_bytes <= target:
                break
            del media.runs[run_id].frags[frag.seq]
            media.total_bytes -= frag.size
            dropped.append((run_id, frag.seq))
            paths.append(media.fragment_path(run_id, frag.seq))
        if paths:
            log.info("Media %s: evicted %d fragments", media.id, len(paths))
            await asyncio.to_thread(_unlink_all, paths)
        return dropped


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)


def _unlink_all(paths: list[Path]) -> None:
    for path in paths:
        path.unlink(missing_ok=True)
