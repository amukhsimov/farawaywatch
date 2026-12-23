"""Rooms, members and the shared playback state.

A room plays one source at a time: a movie shared from a member's computer
(`media_id`, see store.py) or a YouTube video that every member loads in the
embedded YouTube player (`youtube`). Synchronization is the same for both.

The server owns the playback state: `position` at server time `updated_at`,
plus `paused`. While playing, everyone computes the expected position as
position + (server_now - updated_at). A start is scheduled slightly in the
future (updated_at > now) so that all clients begin at the same moment.

`intent_playing` is what the users asked for. Actual playback (`paused`)
only starts when every joined member reports that it has enough buffered at
the current position, and it is paused automatically when a member stalls.
Every change of (paused, position, updated_at) increments `seq`; member
statuses only count for the `seq` they were reported for.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import WebSocket

from .store import Media, MediaStore
from .utils import new_id

log = logging.getLogger(__name__)

START_DELAY = 0.6  # seconds between "everyone is ready" and the synchronized start
STATUS_STALE_AFTER = 15.0  # members that stop reporting are ignored by the gate
END_EPSILON = 0.3
DEFAULT_READY_AHEAD = 3.0  # seconds a member must have buffered to count as ready
MAX_DURATION = 48 * 3600.0


@dataclass
class YouTubeSource:
    video_id: str
    # Reported by the first member whose player has loaded the video; 0 until then.
    duration: float = 0.0

    def public(self) -> dict:
        return {"video_id": self.video_id, "duration": self.duration}


@dataclass
class Member:
    client_id: str
    name: str
    ws: WebSocket
    joined: bool = False  # clicked "join" and has an active player
    ready: bool = False  # enough buffered at the room position
    stalled: bool = False  # ran out of buffer while it should be playing
    position: float = 0.0
    seq: int = -1
    status_at: float = 0.0
    hosting: set[str] = field(default_factory=set)  # media ids this member proved to host
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    writer: asyncio.Task | None = None

    def public(self) -> dict:
        return {
            "id": self.client_id,
            "name": self.name,
            "joined": self.joined,
            "ready": self.ready,
            "stalled": self.stalled,
            "host": bool(self.hosting),
        }


class Room:
    def __init__(self, room_id: str, created_at: float, media_id: str | None = None) -> None:
        self.id = room_id
        self.created_at = created_at
        self.media_id = media_id
        self.youtube: YouTubeSource | None = None
        self.members: dict[str, Member] = {}
        self.last_active = time.time()
        self.intent_playing = False
        self.paused = True
        self.position = 0.0
        self.updated_at = time.time()
        self.seq = 0
        self.waiting_for: list[str] = []
        # Set by the host: how much every member must have buffered before playback starts.
        self.ready_ahead = DEFAULT_READY_AHEAD

    # ------------------------------------------------------------ playback

    def current_position(self, now: float) -> float:
        if self.paused:
            return self.position
        return self.position + max(0.0, now - self.updated_at)

    def playback(self) -> dict:
        return {
            "seq": self.seq,
            "intent_playing": self.intent_playing,
            "paused": self.paused,
            "position": self.position,
            "updated_at": self.updated_at,
            "waiting_for": self.waiting_for,
        }

    def pause_at(self, position: float, now: float) -> None:
        self.paused = True
        self.position = max(0.0, position)
        self.updated_at = now
        self.seq += 1

    def reset_playback(self, now: float) -> None:
        self.intent_playing = False
        self.waiting_for = []
        self.pause_at(0.0, now)

    def cmd_play(self, now: float, position: float | None) -> bool:
        changed = False
        if position is not None and abs(position - self.current_position(now)) > 0.25:
            self.pause_at(position, now)
            changed = True
        if not self.intent_playing:
            self.intent_playing = True
            changed = True
        return changed

    def cmd_pause(self, now: float, position: float | None) -> bool:
        self.intent_playing = False
        self.waiting_for = []
        self.pause_at(self.current_position(now) if position is None else position, now)
        return True

    def cmd_seek(self, now: float, position: float) -> bool:
        # While playing, the seek pauses until everyone has buffered the new
        # position; evaluate() then starts playback for all at once.
        self.pause_at(position, now)
        return True

    def evaluate(self, now: float, duration: float | None) -> bool:
        """Apply the buffering gate. Returns True if the playback state changed."""
        if duration is not None and self.position > duration:
            self.pause_at(duration, now)
            self.intent_playing = False
            return True

        active = [
            m for m in self.members.values() if m.joined and now - m.status_at < STATUS_STALE_AFTER
        ]

        if self.intent_playing and self.paused:
            if duration is None:
                return False
            not_ready = [m for m in active if not (m.seq == self.seq and m.ready)]
            if active and not not_ready:
                self.paused = False
                self.updated_at = now + START_DELAY
                self.seq += 1
                self.waiting_for = []
                return True
            names = [m.name for m in not_ready]
            if names != self.waiting_for:
                self.waiting_for = names
                return True
            return False

        if not self.paused:
            position = self.current_position(now)
            if duration is not None and position >= duration - END_EPSILON:
                self.intent_playing = False
                self.waiting_for = []
                self.pause_at(duration, now)
                return True
            stalled = [m for m in active if m.seq == self.seq and m.stalled]
            if stalled:
                # Rewind a little to where the slowest member actually stopped,
                # but never trust a position far away from the room's.
                behind = [m.position for m in stalled if position - 10 <= m.position <= position]
                self.pause_at(min([position] + behind), now)
                self.waiting_for = [m.name for m in stalled]
                return True
        return False


class RoomManager:
    def __init__(self, root: Path, store: MediaStore) -> None:
        self.root = root
        self.store = store
        self.rooms: dict[str, Room] = {}
        self.root.mkdir(parents=True, exist_ok=True)

    # ---------------------------------------------------------- persistence

    def load_all(self) -> None:
        for path in self.root.glob("*.json"):
            try:
                data = json.loads(path.read_text())
                room = Room(data["id"], data["created_at"], data.get("media_id"))
                room.last_active = data.get("last_active", room.created_at)
                room.position = data.get("position", 0.0)
                if room.media_id and self.store.get(room.media_id) is None:
                    room.media_id = None
                youtube = data.get("youtube")
                if youtube and not room.media_id:
                    room.youtube = YouTubeSource(str(youtube["video_id"]), float(youtube.get("duration", 0.0)))
                self.rooms[room.id] = room
            except Exception:  # noqa: BLE001
                log.exception("Skipping broken room file %s", path)

    def save(self, room: Room) -> None:
        data = {
            "id": room.id,
            "created_at": room.created_at,
            "media_id": room.media_id,
            "youtube": room.youtube.public() if room.youtube else None,
            "last_active": room.last_active,
            "position": room.current_position(time.time()),
        }
        tmp = self.root / f"{room.id}.json.tmp"
        tmp.write_text(json.dumps(data))
        tmp.replace(self.root / f"{room.id}.json")

    def save_all(self) -> None:
        for room in self.rooms.values():
            self.save(room)

    # ----------------------------------------------------------------- rooms

    def create(self) -> Room:
        room = Room(new_id(), time.time())
        self.rooms[room.id] = room
        self.save(room)
        return room

    def get(self, room_id: str) -> Room | None:
        return self.rooms.get(room_id)

    def media_of(self, room: Room) -> Media | None:
        return self.store.get(room.media_id) if room.media_id else None

    def duration_of(self, room: Room) -> float | None:
        """Length of what the room plays, or None while there is nothing or it is unknown."""
        media = self.media_of(room)
        if media is not None:
            return media.duration
        if room.youtube is not None and room.youtube.duration > 0:
            return room.youtube.duration
        return None

    def snapshot(self, room: Room) -> dict:
        media = self.media_of(room)
        media_public = None
        if media is not None:
            media_public = media.public()
            media_public["host_online"] = self.host_online(room, media)
        return {
            "id": room.id,
            "media": media_public,
            "youtube": room.youtube.public() if room.youtube else None,
            "members": [m.public() for m in room.members.values()],
            "settings": {"ready_ahead": room.ready_ahead},
        }

    @staticmethod
    def host_online(room: Room, media: Media) -> bool:
        return any(media.id in m.hosting for m in room.members.values())

    async def set_media(self, room: Room, media: Media) -> None:
        old = room.media_id
        room.media_id = media.id
        room.youtube = None
        self._forget_hosts(room, keep=media.id)
        room.reset_playback(time.time())
        self.save(room)
        if old and old != media.id:
            await self.store.delete(old)
        self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
        self.broadcast(room, {"type": "playback", "playback": room.playback()})

    async def set_youtube(self, room: Room, video_id: str) -> None:
        old = room.media_id
        room.media_id = None
        room.youtube = YouTubeSource(video_id)
        self._forget_hosts(room, keep=None)
        room.reset_playback(time.time())
        self.save(room)
        if old:
            await self.store.delete(old)
        self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
        self.broadcast(room, {"type": "playback", "playback": room.playback()})

    @staticmethod
    def _forget_hosts(room: Room, keep: str | None) -> None:
        """Nobody hosts a movie that the room no longer plays."""
        for member in room.members.values():
            member.hosting.intersection_update({keep} if keep else set())

    async def delete(self, room: Room) -> None:
        self.rooms.pop(room.id, None)
        (self.root / f"{room.id}.json").unlink(missing_ok=True)
        if room.media_id:
            await self.store.delete(room.media_id)

    # --------------------------------------------------------------- members

    def join(self, room: Room, client_id: str, name: str, ws: WebSocket) -> Member:
        previous = room.members.pop(client_id, None)
        if previous is not None:
            self._stop_writer(previous)
        member = Member(client_id=client_id, name=name, ws=ws)
        member.writer = asyncio.create_task(self._writer(member))
        room.members[client_id] = member
        room.last_active = time.time()
        return member

    def leave(self, room: Room, member: Member) -> None:
        if room.members.get(member.client_id) is member:
            del room.members[member.client_id]
        self._stop_writer(member)
        room.last_active = time.time()
        self.save(room)
        self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
        self._evaluate(room)

    def send(self, member: Member, message: dict) -> None:
        member.queue.put_nowait(json.dumps(message))

    def broadcast(self, room: Room, message: dict) -> None:
        text = json.dumps(message)
        for member in room.members.values():
            member.queue.put_nowait(text)

    async def _writer(self, member: Member) -> None:
        try:
            while True:
                text = await member.queue.get()
                await member.ws.send_text(text)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - socket closed; the reader loop cleans up
            pass

    @staticmethod
    def _stop_writer(member: Member) -> None:
        if member.writer and not member.writer.done():
            member.writer.cancel()

    # -------------------------------------------------------------- messages

    async def handle(self, room: Room, member: Member, msg: dict) -> None:
        kind = msg.get("type")
        now = time.time()
        room.last_active = now

        if kind == "ping":
            self.send(member, {"type": "pong", "t0": msg.get("t0"), "server": time.time()})
            return

        if kind == "status":
            before = member.public()
            member.joined = bool(msg.get("joined"))
            member.ready = bool(msg.get("ready"))
            member.stalled = bool(msg.get("stalled"))
            member.position = _float(msg.get("position"), member.position)
            member.seq = int(msg.get("seq", -1))
            member.status_at = now
            if member.public() != before:
                self.broadcast(room, {"type": "members", "members": self._members(room)})
            self._evaluate(room)
            return

        if kind == "name":
            member.name = str(msg.get("name", ""))[:40] or member.name
            self.broadcast(room, {"type": "members", "members": self._members(room)})
            return

        if kind == "host":
            media = self.store.get(str(msg.get("media_id")))
            if media is not None and media.room_id == room.id and msg.get("token") == media.host_token:
                member.hosting.add(media.id)
                self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
            return

        if kind == "settings":
            if room.media_id in member.hosting:
                room.ready_ahead = min(15.0, max(1.0, _float(msg.get("ready_ahead"), room.ready_ahead)))
                self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
            return

        if kind == "duration":
            # A member's YouTube player reports how long the video is. Before playback
            # the player only knows a rounded value, so a later, slightly shorter
            # report refines it; anything else is ignored.
            youtube = room.youtube
            duration = _float(msg.get("duration"), 0.0)
            if (
                youtube is not None
                and msg.get("video_id") == youtube.video_id
                and 1.0 <= duration <= MAX_DURATION
                and (youtube.duration == 0 or 0.05 < youtube.duration - duration < 2.0)
            ):
                youtube.duration = duration
                self.save(room)
                self.broadcast(room, {"type": "room", "room": self.snapshot(room)})
                self._evaluate(room)
            return

        duration = self.duration_of(room)

        changed = False
        if kind == "play":
            changed = room.cmd_play(now, _clamp(msg.get("position"), duration))
        elif kind == "pause":
            changed = room.cmd_pause(now, _clamp(msg.get("position"), duration))
        elif kind == "seek":
            position = _clamp(msg.get("position"), duration)
            if position is not None:
                changed = room.cmd_seek(now, position)
        if changed:
            room.evaluate(now, duration)
            self.broadcast(room, {"type": "playback", "playback": room.playback()})

    def _evaluate(self, room: Room) -> None:
        if room.evaluate(time.time(), self.duration_of(room)):
            self.broadcast(room, {"type": "playback", "playback": room.playback()})

    @staticmethod
    def _members(room: Room) -> list[dict]:
        return [m.public() for m in room.members.values()]

    # ------------------------------------------------------------ media events

    def media_event(self, media: Media, message: dict) -> None:
        """Tell everyone in the media's room about a change of its stream index."""
        room = self.rooms.get(media.room_id)
        if room is not None and room.media_id == media.id:
            self.broadcast(room, {**message, "media_id": media.id})

    def position_of(self, media: Media) -> float:
        room = self.rooms.get(media.room_id)
        return room.current_position(time.time()) if room is not None else 0.0

    # ------------------------------------------------------------------ tick

    def tick(self) -> None:
        """Called every second so the buffering gate also reacts to members going silent."""
        for room in list(self.rooms.values()):
            if room.members:
                self._evaluate(room)

    async def cleanup(self, ttl_hours: float) -> None:
        cutoff = time.time() - ttl_hours * 3600
        for room in list(self.rooms.values()):
            if not room.members and room.last_active < cutoff:
                log.info("Deleting inactive room %s", room.id)
                await self.delete(room)
        referenced = {r.media_id for r in self.rooms.values() if r.media_id}
        for media_id in list(self.store.items):
            if media_id not in referenced:
                await self.store.delete(media_id)


def _float(value, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _clamp(value, duration: float | None) -> float | None:
    if value is None:
        return None
    try:
        position = max(0.0, float(value))
    except (TypeError, ValueError):
        return None
    if duration is not None:
        position = min(position, duration)
    return position
