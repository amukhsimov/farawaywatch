"""ffprobe / ffmpeg glue.

Playback uses one ffmpeg process per viewer request: it reads the (possibly
partially uploaded) source through the internal raw endpoint, starts at the
requested time and writes fragmented MP4 to stdout. Video is copied as is;
audio is copied when browsers can play it and transcoded otherwise.

`-copyts` together with `frag_discont` and `-avoid_negative_ts disabled`
keeps the source timestamps in the fragments (tfdt), so every stream started
at any position lands at the right place on the browser's MSE timeline. All
timestamps are shifted by OUTPUT_TS_OFFSET so they never go negative (B-frame
decode timestamps at the very start would); the client subtracts it again via
SourceBuffer.timestampOffset.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import AsyncIterator, Awaitable, Callable

from .config import settings
from .media import BROWSER_AUDIO_CODECS, Media

log = logging.getLogger(__name__)

OUTPUT_TS_OFFSET = 10.0
READ_SIZE = 256 * 1024


class ProbeError(Exception):
    pass


def raw_url(media: Media) -> str:
    return f"{settings.internal_base_url}/internal/raw/{media.id}?key={settings.internal_key}"


async def probe(media: Media) -> dict:
    proc = await asyncio.create_subprocess_exec(
        settings.ffprobe_bin,
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        raw_url(media),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await proc.communicate()
    except asyncio.CancelledError:
        if proc.returncode is None:
            proc.kill()
        raise
    if proc.returncode != 0:
        message = err.decode(errors="replace").strip().splitlines()
        raise ProbeError(message[-1] if message else "ffprobe failed")
    return normalize_probe(json.loads(out))


def normalize_probe(data: dict) -> dict:
    streams = data.get("streams", [])
    fmt = data.get("format", {})

    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        None,
    )
    if video is None:
        raise ProbeError("В файле нет видеодорожки")

    duration = _to_float(fmt.get("duration")) or _to_float(video.get("duration"))
    if not duration:
        raise ProbeError("Не удалось определить длительность файла")

    audio = []
    for s in streams:
        if s.get("codec_type") != "audio":
            continue
        tags = s.get("tags", {})
        audio.append(
            {
                "index": s["index"],
                "codec": s.get("codec_name", "unknown"),
                "channels": s.get("channels"),
                "language": tags.get("language") or tags.get("LANGUAGE"),
                "title": tags.get("title") or tags.get("TITLE"),
                "default": bool(s.get("disposition", {}).get("default")),
                # Multichannel audio is downmixed on the server: laptops play stereo
                # anyway, and some 5.1 AAC (PCE-based layouts) breaks Chrome's parser.
                "browser_playable": s.get("codec_name") in BROWSER_AUDIO_CODECS
                and (s.get("channels") or 2) <= 2,
            }
        )
    default_audio = next((a["index"] for a in audio if a["default"]), None)
    if default_audio is None and audio:
        default_audio = audio[0]["index"]

    return {
        "duration": duration,
        "container": fmt.get("format_name"),
        "bit_rate": _to_int(fmt.get("bit_rate")),
        "video": {
            "index": video["index"],
            "codec": video.get("codec_name"),
            "profile": video.get("profile"),
            "width": video.get("width"),
            "height": video.get("height"),
            "pix_fmt": video.get("pix_fmt"),
        },
        "audio": audio,
        "default_audio": default_audio,
    }


def build_stream_args(
    media: Media, start: float, audio_index: int | None, transcode_video: bool
) -> list[str]:
    info = media.info
    assert info is not None
    video = info["video"]

    args = [settings.ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin"]
    if start > 0:
        # Start every track at the keyframe before `start`, so audio and video
        # cover the same range of the timeline.
        args += ["-noaccurate_seek", "-ss", f"{start:.3f}"]
    args += ["-i", raw_url(media), "-map", f"0:{video['index']}"]

    audio = next((a for a in info["audio"] if a["index"] == audio_index), None)
    if audio is not None:
        args += ["-map", f"0:{audio['index']}"]

    if transcode_video:
        args += [
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
            "-pix_fmt", "yuv420p", "-vf", "scale=-2:'min(1080,ih)'", "-g", "96",
        ]
    else:
        args += ["-c:v", "copy"]
        if video["codec"] == "hevc":
            args += ["-tag:v", "hvc1"]

    if audio is not None:
        if audio["browser_playable"]:
            args += ["-c:a", "copy"]
        elif settings.audio_codec == "opus":
            args += ["-c:a", "libopus", "-b:a", settings.audio_bitrate, "-ac", "2"]
        else:
            args += ["-c:a", "aac", "-b:a", settings.audio_bitrate, "-ac", "2"]

    args += [
        "-copyts",
        "-output_ts_offset", str(OUTPUT_TS_OFFSET),
        # The MP4 muxer would otherwise shift the first packet to zero.
        "-avoid_negative_ts", "disabled",
        "-map_metadata", "-1",
        "-map_chapters", "-1",
        "-max_muxing_queue_size", "4096",
        "-f", "mp4",
        # frag_discont makes tfdt carry the absolute timestamps.
        "-movflags", "+frag_keyframe+empty_moov+default_base_moof+frag_discont",
        "-frag_duration", "1000000",
        "-use_editlist", "0",
        "-flush_packets", "1",
        "pipe:1",
    ]
    return args


async def stream_process(
    args: list[str], is_disconnected: Callable[[], Awaitable[bool]]
) -> AsyncIterator[bytes]:
    """Yield ffmpeg stdout; kill ffmpeg as soon as the viewer goes away."""
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    assert proc.stdout is not None and proc.stderr is not None
    stderr_task = asyncio.create_task(proc.stderr.read())
    try:
        while True:
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(READ_SIZE), 2.0)
            except TimeoutError:
                # ffmpeg may sit idle for a long time while waiting for the
                # uploader; make sure the viewer is still there.
                if await is_disconnected():
                    break
                continue
            if not chunk:
                break
            yield chunk
    finally:
        if proc.returncode is None:
            proc.kill()
        asyncio.get_running_loop().create_task(_reap(proc, stderr_task))


async def _reap(proc: asyncio.subprocess.Process, stderr_task: asyncio.Task) -> None:
    code = await proc.wait()
    err = (await stderr_task).decode(errors="replace").strip()
    if code not in (0, -9) and err:
        log.warning("ffmpeg exited with %s: %s", code, err[-800:])


def _to_float(value) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _to_int(value) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None
