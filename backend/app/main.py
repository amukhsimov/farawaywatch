"""HTTP and WebSocket entry points."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

from .config import settings
from .media import Media, MediaStore
from .rooms import RoomManager
from .streaming import OUTPUT_TS_OFFSET, ProbeError, build_stream_args, probe, stream_process

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("farawaywatch")


def _on_demand(media: Media, chunk: int) -> None:
    rooms.on_demand(media, chunk)


store = MediaStore(settings.data_dir / "media", settings.chunk_size, _on_demand)
rooms = RoomManager(settings.data_dir / "rooms", store)


# --------------------------------------------------------------------- lifecycle


def start_probe(media: Media) -> None:
    async def run() -> None:
        try:
            media.info = await probe(media)
            media.error = None
            log.info("Probed %s: %s", media.id, media.info)
        except asyncio.CancelledError:
            raise
        except ProbeError as exc:
            media.error = str(exc)
            log.warning("Probe failed for %s: %s", media.id, exc)
        except Exception as exc:  # noqa: BLE001
            media.error = "Не удалось прочитать файл"
            log.exception("Probe crashed for %s: %s", media.id, exc)
        if not media.deleted:
            media.save_meta()
            rooms.media_updated(media)

    if media.probe_task is None or media.probe_task.done():
        media.probe_task = asyncio.create_task(run())


async def background_loop() -> None:
    last_flush = last_cleanup = time.monotonic()
    while True:
        await asyncio.sleep(1.0)
        try:
            rooms.tick()
            now = time.monotonic()
            if now - last_flush > 3:
                store.flush_all()
                last_flush = now
            if now - last_cleanup > 3600:
                await rooms.cleanup(settings.room_ttl_hours)
                last_cleanup = now
        except Exception:  # noqa: BLE001
            log.exception("Background loop iteration failed")


@asynccontextmanager
async def lifespan(_: FastAPI):
    store.load_all()
    rooms.load_all()
    await rooms.cleanup(settings.room_ttl_hours)
    for media in store.items.values():
        if media.info is None and media.error is None:
            start_probe(media)
    task = asyncio.create_task(background_loop())
    log.info("Data dir: %s, static dir: %s", settings.data_dir, settings.static_dir)
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        store.flush_all()
        rooms.save_all()


app = FastAPI(title="farawaywatch", lifespan=lifespan, docs_url=None, redoc_url=None)


# ---------------------------------------------------------------------- rooms


class CreateRoomBody(BaseModel):
    password: str = ""


class CreateMediaBody(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    size: int = Field(gt=0)


class ResumeBody(BaseModel):
    token: str
    size: int
    head_sha256: str = ""  # empty when the browser has no WebCrypto (plain http)


@app.get("/api/config")
async def get_config() -> dict:
    return {"password_required": bool(settings.room_password)}


@app.post("/api/rooms")
async def create_room(body: CreateRoomBody) -> dict:
    if settings.room_password and body.password != settings.room_password:
        raise HTTPException(403, "Неверный пароль")
    room = rooms.create()
    return {"id": room.id}


@app.get("/api/rooms/{room_id}")
async def get_room(room_id: str) -> dict:
    room = rooms.get(room_id)
    if room is None:
        raise HTTPException(404, "Комната не найдена")
    return rooms.snapshot(room)


@app.post("/api/rooms/{room_id}/media")
async def create_media(room_id: str, body: CreateMediaBody) -> dict:
    room = rooms.get(room_id)
    if room is None:
        raise HTTPException(404, "Комната не найдена")
    if body.size > settings.max_upload_bytes:
        limit_gb = settings.max_upload_bytes / 1024**3
        raise HTTPException(413, f"Файл больше лимита {limit_gb:.0f} ГБ")
    media = store.create(room.id, body.name, body.size)
    await rooms.set_media(room, media)
    start_probe(media)
    return {"media": media.public(), "upload_token": media.upload_token}


# --------------------------------------------------------------------- upload


def _uploadable_media(media_id: str, token: str | None) -> Media:
    media = store.get(media_id)
    if media is None or media.deleted:
        raise HTTPException(404, "Файл не найден")
    if token != media.upload_token:
        raise HTTPException(403, "Нет прав на загрузку")
    return media


@app.post("/api/media/{media_id}/resume")
async def resume_upload(media_id: str, body: ResumeBody) -> dict:
    media = _uploadable_media(media_id, body.token)
    if body.size != media.size:
        return {"ok": False, "reason": "Размер файла не совпадает"}
    digest = await media.head_digest()
    if digest is not None and body.head_sha256 and digest != body.head_sha256:
        return {"ok": False, "reason": "Это другой файл"}
    return {"ok": True, "ranges": media.present_ranges()}


@app.put("/api/media/{media_id}/chunks/{index}", response_model=None)
async def upload_chunk(media_id: str, index: int, request: Request) -> Response | dict:
    media = _uploadable_media(media_id, request.headers.get("x-upload-token"))
    declared = request.headers.get("content-length")
    if declared is not None and int(declared) > media.chunk_size:
        raise HTTPException(413, "Кусок слишком большой")
    try:
        data = await request.body()
    except ClientDisconnect:
        # The uploader aborts chunks that became irrelevant after a seek.
        return Response(status_code=499)
    try:
        await media.write_chunk(index, data)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(410, "Файл удалён") from exc
    return {"received": media.received, "n_chunks": media.n_chunks}


# ------------------------------------------------------------------ streaming


def _parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Parse a single `bytes=a-b` / `bytes=a-` range. None means the whole file."""
    if not header or not header.startswith("bytes="):
        return None
    spec = header[len("bytes="):].split(",")[0].strip()
    start_s, _, end_s = spec.partition("-")
    if not start_s:  # suffix range: last N bytes
        length = int(end_s)
        return max(0, size - length), size - 1
    start = int(start_s)
    end = int(end_s) if end_s else size - 1
    return start, min(end, size - 1)


@app.get("/internal/raw/{media_id}")
async def internal_raw(media_id: str, request: Request, key: str = "") -> Response:
    """Partially uploaded file for ffprobe/ffmpeg; waits for (and demands) missing chunks."""
    client = request.client.host if request.client else ""
    if key != settings.internal_key or client not in ("127.0.0.1", "::1"):
        raise HTTPException(404)
    media = store.get(media_id)
    if media is None:
        raise HTTPException(404)

    rng = _parse_range(request.headers.get("range"), media.size)
    start, end = rng if rng else (0, media.size - 1)
    if start >= media.size or start > end:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{media.size}"})

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(end - start + 1),
        "Content-Type": "application/octet-stream",
    }
    if rng:
        headers["Content-Range"] = f"bytes {start}-{end}/{media.size}"

    async def body():
        position = start
        while position <= end:
            index = position // media.chunk_size
            if not await media.wait_chunk(index, request.is_disconnected):
                return
            chunk_offset, chunk_length = media.chunk_span(index)
            stop = min(end + 1, chunk_offset + chunk_length)
            try:
                data = await media.read(position, stop - position)
            except OSError:
                return
            yield data
            position = stop

    return StreamingResponse(body(), status_code=206 if rng else 200, headers=headers)


@app.get("/api/rooms/{room_id}/stream")
async def stream(
    room_id: str,
    request: Request,
    media: str = Query(...),
    t: float = 0.0,
    audio: int | None = None,
    vt: bool = False,
) -> StreamingResponse:
    room = rooms.get(room_id)
    item = store.get(media)
    if room is None or item is None or item.room_id != room.id:
        raise HTTPException(404, "Файл не найден")
    if item.info is None:
        raise HTTPException(409, item.error or "Файл ещё не готов")
    start = min(max(0.0, t), item.info["duration"])
    if audio is None:
        audio = item.info["default_audio"]
    args = build_stream_args(item, start, audio, vt)
    return StreamingResponse(
        stream_process(args, request.is_disconnected),
        media_type="video/mp4",
        headers={
            "Cache-Control": "no-store",
            "X-Timestamp-Offset": str(OUTPUT_TS_OFFSET),
        },
    )


# ------------------------------------------------------------------ websocket


@app.websocket("/ws/rooms/{room_id}")
async def room_socket(ws: WebSocket, room_id: str, client_id: str, name: str = "Гость") -> None:
    room = rooms.get(room_id)
    if room is None or not client_id:
        await ws.close(code=4404)
        return
    await ws.accept()
    member = rooms.join(room, client_id[:64], name[:40] or "Гость", ws)
    rooms.send(
        member,
        {
            "type": "welcome",
            "client_id": member.client_id,
            "room": rooms.snapshot(room),
            "playback": room.playback(),
            "server": time.time(),
        },
    )
    rooms.broadcast(room, {"type": "room", "room": rooms.snapshot(room)})
    try:
        while True:
            text = await ws.receive_text()
            try:
                message = json.loads(text)
            except json.JSONDecodeError:
                continue
            if not isinstance(message, dict):
                continue
            try:
                await rooms.handle(room, member, message)
            except (TypeError, ValueError):
                log.warning("Ignoring malformed message from %s: %.200s", member.client_id, text)
    except WebSocketDisconnect:
        pass
    finally:
        rooms.leave(room, member)


# --------------------------------------------------------------------- static

if settings.static_dir.is_dir():
    index_html = settings.static_dir / "index.html"

    @app.get("/r/{room_id}", include_in_schema=False)
    async def room_page(room_id: str) -> FileResponse:
        return FileResponse(index_html, headers={"Cache-Control": "no-cache"})

    app.mount("/", StaticFiles(directory=settings.static_dir, html=True), name="static")
else:
    log.warning("Static dir %s not found; serving API only", settings.static_dir)
