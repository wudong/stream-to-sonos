#!/usr/bin/env python3
"""Measure the local (browser -> helper -> Sonos socket) latency. No Sonos needed.

Plays the role of the extension (real-time PCM uploads) and of the speaker
(HTTP GET on the stream), against the real helper Session and a real FFmpeg.

    python3 scripts/bench-latency.py [--frames 9600] [--seconds 6] [--host helper]

"Age" is how old the newest audio of an MP3 frame is when it reaches a given
point, counted from the moment the browser captured its last sample. A speaker
that stops reading cannot be emulated here: the loopback interface buffers
megabytes in the kernel. That case is covered by the Listener unit tests.
"""
import argparse
import http.client
import importlib
import os
import shutil
import random
import socket
import statistics
import struct
import sys
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

RATE, MP3_BYTES_PER_SECOND, FRAME_SAMPLES = 48000, 24000, 1152
ORIGIN = "chrome-extension://bench"


class Tap:
    """Wraps FFmpeg's stdout: records when each MP3 byte reaches the helper."""

    def __init__(self, raw):
        self.raw, self.marks, self.data, self.total = raw, [], bytearray(), 0

    def _read(self, size=65536):
        chunk = os.read(self.raw.fileno(), size if size and size > 0 else 65536)
        self.total += len(chunk)
        self.data += chunk
        self.marks.append((time.monotonic(), self.total))
        return chunk

    read = read1 = _read

    def fileno(self):
        return self.raw.fileno()

    def close(self):
        self.raw.close()


def time_of(marks, offset):
    """First time at which the cumulative byte count reached offset."""
    for moment, total in marks:
        if total >= offset:
            return moment
    return None


def summary(values):
    if not values:
        return "n/a"
    values = sorted(values)
    return "mean {:6.1f}  p95 {:6.1f}  max {:6.1f} ms".format(
        statistics.mean(values) * 1000, values[int(len(values) * 0.95) - 1] * 1000, values[-1] * 1000)


def http_cost(host, port, token, rounds=200):
    """Per-upload HTTP cost: fresh connection + preflight versus one kept-alive connection."""
    body = b"\x00" * 4
    headers = {"Origin": ORIGIN, "X-Session-Token": token, "Content-Type": "application/octet-stream"}
    results = {}
    start = time.perf_counter()
    for _ in range(rounds):
        for method, payload in (("OPTIONS", None), ("POST", body)):
            connection = http.client.HTTPConnection(host, port, timeout=5)
            connection.request(method, "/pcm", body=payload, headers=headers)
            connection.getresponse().read()
            connection.close()
    results["new connection + preflight"] = (time.perf_counter() - start) / rounds
    connection = http.client.HTTPConnection(host, port, timeout=5)
    try:
        start = time.perf_counter()
        for _ in range(rounds):
            connection.request("POST", "/pcm", body=body, headers=headers)
            response = connection.getresponse()
            response.read()
            if response.getheader("Connection", "").lower() == "close":
                raise ConnectionError
        results["keep-alive, no preflight"] = (time.perf_counter() - start) / rounds
    except (ConnectionError, OSError, http.client.HTTPException):
        results["keep-alive, no preflight"] = None  # server closes every connection
    connection.close()
    return results


def run(host, ffmpeg, frames, seconds):
    taps = []
    real_popen = host.subprocess.Popen

    def popen(*args, **kwargs):
        process = real_popen(*args, **kwargs)
        taps.append(Tap(process.stdout))
        process.stdout = taps[-1]
        return process

    def soap(*args, **kwargs):
        return ET.fromstring("<r><CurrentURI>x</CurrentURI></r>")

    with patch.object(host, "group_target", return_value="127.0.0.1"), patch.object(host, "soap", side_effect=soap), \
            patch.object(host.subprocess, "Popen", side_effect=popen):
        session = host.Session("192.168.1.2", ffmpeg, ORIGIN, lambda **event: None)
    tap = taps[0]
    port = session.server.server_port
    token = session.connection()["token"]
    noise = random.Random(1)  # never repeats, so the speaker's bytes can be located in the stream
    received, joined, stop = [], [], threading.Event()
    keepalive = [True]

    def speaker():
        time.sleep(2.0)  # join a stream that is already running, like Sonos after SetAVTransportURI
        sock = socket.socket()
        sock.connect(("127.0.0.1", port))
        sock.sendall("GET {} HTTP/1.1\r\nHost: x\r\n\r\n".format(session.path).encode())
        joined.append((time.monotonic(), tap.total))
        data, count, header_done = b"", 0, False
        while not stop.is_set():
            try:
                chunk = sock.recv(4096)
            except OSError:
                break
            if not chunk:
                break
            now = time.monotonic()
            if not header_done:
                data += chunk
                if b"\r\n\r\n" not in data:
                    continue
                chunk, header_done = data.split(b"\r\n\r\n", 1)[1], True
            count += len(chunk)
            received.append((now, count, chunk))
        sock.close()

    thread = threading.Thread(target=speaker, daemon=True)
    thread.start()
    connection = None
    start = time.monotonic()
    post_times = []
    total = int(seconds * RATE / frames)
    headers = {"Origin": ORIGIN, "X-Session-Token": token, "Content-Type": "application/octet-stream"}
    for index in range(total):
        # The chunk exists once its last sample is captured.
        if connection is None:
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        pcm = struct.pack("<{}h".format(frames * 2), *(noise.randint(-8000, 8000) for _ in range(frames * 2)))
        due = start + (index + 1) * frames / RATE
        delay = due - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        began = time.perf_counter()
        connection.request("POST", "/pcm", body=pcm, headers=headers)
        response = connection.getresponse()
        response.read()
        if response.getheader("Connection", "").lower() == "close":
            keepalive[0] = False
            connection.close()
            connection = None
        post_times.append(time.perf_counter() - began)
    time.sleep(0.3)
    stop.set()
    cost = http_cost("127.0.0.1", port, token)
    session.close()
    thread.join(2)

    # Age of every complete MP3 frame when the helper reads it from FFmpeg.
    frame_bytes = MP3_BYTES_PER_SECOND * FRAME_SAMPLES // RATE
    helper_age = []
    for index in range(10, tap.total // frame_bytes):
        moment = time_of(tap.marks, (index + 1) * frame_bytes)
        helper_age.append(moment - (start + (index + 1) * FRAME_SAMPLES / RATE))
    # Align the speaker's bytes to the global stream to get delivery age and stale pre-roll.
    stream = b"".join(chunk for _, _, chunk in received)
    offset = bytes(tap.data).find(stream[:1024]) if len(stream) >= 1024 else -1
    result = {"frames": frames, "chunk_ms": frames * 1000 / RATE, "keepalive": keepalive[0], "post": post_times,
              "helper_age": helper_age, "cost": cost, "first_mp3": tap.marks[0][0] - start if tap.marks else None}
    if offset >= 0:
        result["preroll"] = (joined[0][1] - offset) / MP3_BYTES_PER_SECOND
        arrivals = [(moment, offset + count) for moment, count, _ in received]
        first = (joined[0][1] + MP3_BYTES_PER_SECOND) // frame_bytes  # steady state: 1 s after joining
        result["speaker_age"] = [time_of(arrivals, (index + 1) * frame_bytes) - (start + (index + 1) * FRAME_SAMPLES / RATE)
                                 for index in range(first, (offset + len(stream)) // frame_bytes)]
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--frames", type=int, nargs="*", default=[9600, 4800, 2400, 1200])
    parser.add_argument("--seconds", type=float, default=6)
    parser.add_argument("--host", default=str(Path(__file__).resolve().parents[1] / "helper"))
    args = parser.parse_args()
    sys.path.insert(0, args.host)
    host = importlib.import_module("host")
    ffmpeg = os.environ.get("SONOS_TEST_FFMPEG") or shutil.which("ffmpeg")
    if not ffmpeg:
        sys.exit("FFmpeg not found")
    print("helper:", host.__file__)
    for frames in args.frames:
        result = run(host, ffmpeg, frames, args.seconds)
        print("\nupload chunk {} frames = {:.0f} ms, keep-alive {}".format(frames, result["chunk_ms"], result["keepalive"]))
        print("  first MP3 bytes after capture start : {:6.1f} ms".format(result["first_mp3"] * 1000))
        print("  POST round trip                     :", summary(result["post"]))
        print("  audio age leaving FFmpeg            :", summary(result["helper_age"]))
        print("  audio age at speaker socket         :", summary(result.get("speaker_age")))
        if "preroll" in result:
            print("  stale pre-roll replayed on connect  : {:6.0f} ms".format(result["preroll"] * 1000))
    for label, value in result["cost"].items():
        print("  HTTP cost per upload, {:27}: {}".format(label, "n/a" if value is None else "{:.2f} ms".format(value * 1000)))


if __name__ == "__main__":
    main()
