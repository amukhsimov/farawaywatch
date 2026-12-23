"""HTTP and WebSocket entry points."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

from .config import settings
from .rooms import MAX_DURATION, RoomManager
from .store import Media, MediaStore

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("farawaywatch")

store = MediaStore(settings.data_dir / "media", settings.max_cache_bytes)
rooms = RoomManager(settings.data_dir / "rooms", store)

# Fragments never change once uploaded, so browsers may keep them.
IMMUTABLE = {"Cache-Control": "private, max-age=86400, immutable"}
PROBE_LIMIT = 8 * 1024 * 1024


# --------------------------------------------------------------------- lifecycle


async def background_loop() -> None:
    last_cleanup = time.monotonic()
    while True:
        await asyncio.sleep(1.0)
        try:
            rooms.tick()
            if time.monotonic() - last_cleanup > 3600:
                await rooms.cleanup(settings.room_ttl_hours)
                rooms.save_all()
                last_cleanup = time.monotonic()
        except Exception:  # noqa: BLE001
            log.exception("Background loop iteration failed")


@asynccontextmanager
async def lifespan(_: FastAPI):
    store.reset()
    rooms.load_all()
    await rooms.cleanup(settings.room_ttl_hours)
    task = asyncio.create_task(background_loop())
    log.info("Data dir: %s, static dir: %s", settings.data_dir, settings.static_dir)
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        rooms.save_all()


app = FastAPI(title="farawaywatch", lifespan=lifespan, docs_url=None, redoc_url=None)


# ---------------------------------------------------------------------- rooms


class CreateRoomBody(BaseModel):
    password: str = ""


class VideoInfo(BaseModel):
    width: int = Field(ge=0, le=16384)
    height: int = Field(ge=0, le=16384)
    codec: str = Field(default="", max_length=40)


class CreateMediaBody(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    size: int = Field(gt=0)
    duration: float = Field(gt=0, le=MAX_DURATION)
    video: VideoInfo


class YouTubeBody(BaseModel):
    video_id: str = Field(pattern=r"^[A-Za-z0-9_-]{11}$")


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
    """Announce the movie the caller is going to share. No file is uploaded."""
    room = rooms.get(room_id)
    if room is None:
        raise HTTPException(404, "Комната не найдена")
    media = store.create(room.id, body.name, body.size, body.duration, body.video.model_dump())
    await rooms.set_media(room, media)
    return {"media": media.public(), "host_token": media.host_token}


@app.post("/api/rooms/{room_id}/youtube")
async def set_youtube(room_id: str, body: YouTubeBody) -> dict:
    """Make the room play a YouTube video. Every member loads it from YouTube directly."""
    room = rooms.get(room_id)
    if room is None:
        raise HTTPException(404, "Комната не найдена")
    await rooms.set_youtube(room, body.video_id)
    return rooms.snapshot(room)


# -------------------------------------------------------------- stream upload


def _hosted_media(media_id: str, request: Request) -> Media:
    media = store.get(media_id)
    if media is None or media.deleted:
        raise HTTPException(404, "Фильм не найден")
    if request.headers.get("x-host-token") != media.host_token:
        raise HTTPException(403, "Нет прав ведущего")
    return media


async def _read_body(request: Request, limit: int) -> bytes | None:
    """Request body, or None when the client aborted the upload."""
    declared = request.headers.get("content-length")
    if declared is not None and int(declared) > limit:
        raise HTTPException(413, "Слишком большой кусок")
    try:
        data = await request.body()
    except ClientDisconnect:
        return None
    if len(data) > limit:
        raise HTTPException(413, "Слишком большой кусок")
    if not data:
        raise HTTPException(400, "Пустое тело запроса")
    return data


@app.put("/api/media/{media_id}/runs/{run_id}/init", response_model=None)
async def put_init(
    media_id: str,
    run_id: int,
    request: Request,
    start: float,
    mime: str,
    label: str = "",
    floor: bool = False,
) -> Response | dict:
    media = _hosted_media(media_id, request)
    if run_id < 0 or not 0 <= start <= media.duration or len(mime) > 200 or len(label) > 80:
        raise HTTPException(400, "Некорректные параметры потока")
    data = await _read_body(request, settings.max_fragment_bytes)
    if data is None:
        return Response(status_code=499)
    try:
        run, created = await store.put_init(media, run_id, start, mime, label, floor, data)
    except OSError as exc:
        raise HTTPException(410, "Фильм удалён") from exc
    if created:
        rooms.media_event(media, {"type": "run", "run": run.meta()})
    return {"ok": True}


@app.put("/api/media/{media_id}/runs/{run_id}/frags/{seq}", response_model=None)
async def put_fragment(
    media_id: str, run_id: int, seq: int, request: Request, start: float, end: float
) -> Response | dict:
    media = _hosted_media(media_id, request)
    run = media.runs.get(run_id)
    if run is None:
        raise HTTPException(409, "Сначала нужно отправить init-сегмент")
    if not 0 <= seq < 1_000_000 or not -1 <= start < end <= media.duration + 5:
        raise HTTPException(400, "Некорректные параметры куска")
    data = await _read_body(request, settings.max_fragment_bytes)
    if data is None:
        return Response(status_code=499)
    try:
        frag, created = await store.put_fragment(media, run, seq, start, end, data)
    except OSError as exc:
        raise HTTPException(410, "Фильм удалён") from exc
    if created:
        rooms.media_event(
            media,
            {"type": "frag", "run": run.id, "frag": [frag.seq, frag.start, frag.end, frag.size]},
        )
        dropped = await store.evict(media, rooms.position_of(media))
        if dropped:
            rooms.media_event(media, {"type": "drop", "frags": dropped})
    return {"ok": True}


@app.post("/api/probe")
async def probe_uplink(request: Request) -> dict:
    """Swallows the body so the client can measure its upload speed."""
    data = await _read_body(request, PROBE_LIMIT)
    return {"bytes": len(data or b"")}


# ------------------------------------------------------------ stream download


@app.get("/api/media/{media_id}/runs/{run_id}/init")
async def get_init(media_id: str, run_id: int) -> FileResponse:
    media = store.get(media_id)
    if media is None or run_id not in media.runs:
        raise HTTPException(404, "Поток не найден")
    return FileResponse(media.init_path(run_id), media_type="video/mp4", headers=IMMUTABLE)


@app.get("/api/media/{media_id}/runs/{run_id}/frags/{seq}")
async def get_fragment(media_id: str, run_id: int, seq: int) -> FileResponse:
    media = store.get(media_id)
    run = media.runs.get(run_id) if media else None
    if media is None or run is None or seq not in run.frags:
        raise HTTPException(404, "Кусок не найден")
    return FileResponse(media.fragment_path(run_id, seq), media_type="video/mp4", headers=IMMUTABLE)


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
