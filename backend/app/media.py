"""Media files that are uploaded in chunks, in any order, while being read.

The uploader's browser keeps the original file. The server stores what has
arrived so far in a sparse file plus a one-byte-per-chunk bitmap. Readers
(ffprobe / ffmpeg through the internal raw endpoint) wait for missing chunks
and report them as "demanded", which is forwarded to the uploader so that it
uploads that part of the file next. This is what makes seeking into a part of
the movie that has not been uploaded yet work.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import shutil
import time
from pathlib import Path
from typing import Awaitable, Callable

from .utils import new_id, new_token

log = logging.getLogger(__name__)

DemandCallback = Callable[["Media", int], None]

# Audio codecs copied as is into fragmented MP4 (if mono/stereo); anything else is transcoded.
BROWSER_AUDIO_CODECS = {"aac", "opus", "mp3"}


class Media:
    def __init__(self, directory: Path, meta: dict, on_demand: DemandCallback) -> None:
        self.dir = directory
        self.id: str = meta["id"]
        self.room_id: str = meta["room_id"]
        self.name: str = meta["name"]
        self.size: int = meta["size"]
        self.chunk_size: int = meta["chunk_size"]
        self.upload_token: str = meta["upload_token"]
        self.created_at: float = meta["created_at"]
        self.info: dict | None = meta.get("info")
        self.error: str | None = meta.get("error")
        self.n_chunks = max(1, -(-self.size // self.chunk_size))

        bitmap_path = self.dir / "chunks.bin"
        if bitmap_path.exists():
            self.bitmap = bytearray(bitmap_path.read_bytes())
        else:
            self.bitmap = bytearray(self.n_chunks)
        if len(self.bitmap) != self.n_chunks:
            self.bitmap = bytearray(self.n_chunks)
        self.received = sum(1 for b in self.bitmap if b)

        self._fd: int | None = os.open(self.dir / "data.bin", os.O_RDWR)
        self._cond = asyncio.Condition()
        self._bitmap_dirty = False
        self._on_demand = on_demand
        self._last_demand: tuple[int, float] = (-1, 0.0)
        self.deleted = False
        self.probe_task: asyncio.Task | None = None

    # ----------------------------------------------------------------- state

    @property
    def complete(self) -> bool:
        return self.received >= self.n_chunks

    def chunk_span(self, index: int) -> tuple[int, int]:
        """Byte offset and length of chunk `index`."""
        offset = index * self.chunk_size
        return offset, min(self.chunk_size, self.size - offset)

    def present_ranges(self) -> list[list[int]]:
        """Runs of uploaded chunks as [start, end) index pairs."""
        ranges: list[list[int]] = []
        start = None
        for i, flag in enumerate(self.bitmap):
            if flag and start is None:
                start = i
            elif not flag and start is not None:
                ranges.append([start, i])
                start = None
        if start is not None:
            ranges.append([start, self.n_chunks])
        return ranges

    def meta(self) -> dict:
        return {
            "id": self.id,
            "room_id": self.room_id,
            "name": self.name,
            "size": self.size,
            "chunk_size": self.chunk_size,
            "upload_token": self.upload_token,
            "created_at": self.created_at,
            "info": self.info,
            "error": self.error,
        }

    def public(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "size": self.size,
            "chunk_size": self.chunk_size,
            "n_chunks": self.n_chunks,
            "received": self.received,
            "complete": self.complete,
            "info": self.info,
            "error": self.error,
        }

    def save_meta(self) -> None:
        _atomic_write(self.dir / "meta.json", json.dumps(self.meta()).encode())

    def flush_bitmap(self) -> None:
        if self._bitmap_dirty and not self.deleted:
            _atomic_write(self.dir / "chunks.bin", bytes(self.bitmap))
            self._bitmap_dirty = False

    # -------------------------------------------------------------- writing

    async def write_chunk(self, index: int, data: bytes) -> None:
        if not 0 <= index < self.n_chunks:
            raise ValueError("chunk index out of range")
        offset, length = self.chunk_span(index)
        if len(data) != length:
            raise ValueError(f"chunk {index} must be {length} bytes, got {len(data)}")
        if self.bitmap[index]:
            return
        fd = self._require_fd()
        await asyncio.to_thread(os.pwrite, fd, data, offset)
        if self.deleted:
            return
        self.bitmap[index] = 1
        self.received += 1
        self._bitmap_dirty = True
        async with self._cond:
            self._cond.notify_all()

    # -------------------------------------------------------------- reading

    async def read(self, offset: int, length: int) -> bytes:
        fd = self._require_fd()
        return await asyncio.to_thread(os.pread, fd, length, offset)

    async def wait_chunk(self, index: int, is_gone: Callable[[], Awaitable[bool]]) -> bool:
        """Wait until chunk `index` is uploaded, demanding it from the uploader.

        Returns False if the reader disconnected or the media was deleted.
        """
        while not self.bitmap[index]:
            if self.deleted or await is_gone():
                return False
            self.demand(index)
            try:
                async with self._cond:
                    await asyncio.wait_for(
                        self._cond.wait_for(lambda: self.bitmap[index] or self.deleted), 2.0
                    )
            except TimeoutError:
                pass
        return not self.deleted

    def demand(self, index: int) -> None:
        last_index, last_at = self._last_demand
        now = time.monotonic()
        if index == last_index and now - last_at < 2.0:
            return
        self._last_demand = (index, now)
        log.debug("Media %s: demanding chunk %d", self.id, index)
        self._on_demand(self, index)

    async def head_digest(self) -> str | None:
        """SHA-256 of chunk 0, used to check that a resumed upload is the same file."""
        if not self.bitmap[0]:
            return None
        _, length = self.chunk_span(0)
        return hashlib.sha256(await self.read(0, length)).hexdigest()

    # -------------------------------------------------------------- cleanup

    def close(self) -> None:
        """Mark as deleted; readers and writers stop on their next check."""
        self.deleted = True
        if self.probe_task and not self.probe_task.done():
            self.probe_task.cancel()

    def release_fd(self) -> None:
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    def _require_fd(self) -> int:
        if self._fd is None:
            raise FileNotFoundError("media was deleted")
        return self._fd

    async def wake_all(self) -> None:
        async with self._cond:
            self._cond.notify_all()


class MediaStore:
    def __init__(self, root: Path, chunk_size: int, on_demand: DemandCallback) -> None:
        self.root = root
        self.chunk_size = chunk_size
        self.on_demand = on_demand
        self.items: dict[str, Media] = {}
        self.root.mkdir(parents=True, exist_ok=True)

    def load_all(self) -> None:
        for meta_path in self.root.glob("*/meta.json"):
            try:
                meta = json.loads(meta_path.read_text())
                self.items[meta["id"]] = Media(meta_path.parent, meta, self.on_demand)
            except Exception:  # noqa: BLE001 - a broken entry must not stop startup
                log.exception("Skipping broken media entry %s", meta_path.parent)

    def create(self, room_id: str, name: str, size: int) -> Media:
        media_id = new_id()
        directory = self.root / media_id
        directory.mkdir(parents=True)
        with open(directory / "data.bin", "wb") as fh:
            fh.truncate(size)  # sparse file, filled as chunks arrive
        meta = {
            "id": media_id,
            "room_id": room_id,
            "name": name,
            "size": size,
            "chunk_size": self.chunk_size,
            "upload_token": new_token(),
            "created_at": time.time(),
        }
        media = Media(directory, meta, self.on_demand)
        media.save_meta()
        self.items[media_id] = media
        return media

    def get(self, media_id: str) -> Media | None:
        return self.items.get(media_id)

    async def delete(self, media_id: str) -> None:
        media = self.items.pop(media_id, None)
        if media is None:
            return
        media.close()
        await media.wake_all()
        # Let in-flight pread/pwrite calls finish before the descriptor number can be reused.
        await asyncio.sleep(1.0)
        media.release_fd()
        await asyncio.to_thread(shutil.rmtree, media.dir, True)

    def flush_all(self) -> None:
        for media in self.items.values():
            media.flush_bitmap()


def _atomic_write(path: Path, data: bytes) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
