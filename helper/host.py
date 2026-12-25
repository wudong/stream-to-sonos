"""Local Sonos native host. Python standard library + an installed FFmpeg binary."""
import collections
import ipaddress
import json
import os
import queue
import re
import secrets
import select
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.sax.saxutils import escape

def runtime_root():
    # Mutable config, cache and FFmpeg belong next to the EXE, not in _internal.
    return Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent


ROOT = runtime_root()
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
CACHE = ROOT / "known-devices.json"


def posix_addresses():
    """macOS/Linux: the machine name often resolves to one address or none.

    Adds the default-route address (a connected UDP socket sends nothing) and,
    where available, every IPv4 address listed by ifconfig. Unused on Windows.
    """
    if os.name == "nt":
        return []
    values = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("239.255.255.250", 1900))
            values.append(sock.getsockname()[0])
    except OSError:
        pass
    try:
        listing = subprocess.run(["/sbin/ifconfig"], capture_output=True, timeout=3).stdout.decode("ascii", "replace")
        values += re.findall(r"^\s+inet (\d+\.\d+\.\d+\.\d+)", listing, re.MULTILINE)
    except (OSError, subprocess.SubprocessError):
        pass
    return values


def interface_addresses():
    """Windows resolves the machine name to addresses on all active adapters."""
    values = []
    try:
        values += [item[4][0] for item in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET, socket.SOCK_DGRAM)]
    except OSError:
        if os.name == "nt":
            raise
    addresses = set()
    for value in values + posix_addresses():
        try:
            addresses.add(local_ip(value))
        except ValueError:
            pass
    return sorted(addresses)


def ffmpeg_path(config=None):
    """Windows keeps the bundled ffmpeg.exe; elsewhere use config, install folder, PATH or Homebrew."""
    configured = (config or {}).get("ffmpeg")
    if configured:
        return Path(configured)
    if os.name == "nt":
        return ROOT / "ffmpeg.exe"
    candidates = [ROOT / "ffmpeg", shutil.which("ffmpeg"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
    for candidate in candidates:
        if candidate and os.access(str(candidate), os.X_OK):
            return Path(candidate)
    raise RuntimeError("FFmpeg not found. Install it (brew install ffmpeg) and run scripts/install-mac.sh again.")


def ssdp_discover(timeout=3.0, grace=0.3):
    """Probe every adapter concurrently instead of relying on the multicast route.

    One Sonos answer is enough, because its topology lists every room. So the
    search ends a short grace period after the first Sonos answer (other
    adapters and households may still reply in it) instead of always using the
    whole timeout, which remains the limit when nothing answers.
    """
    sockets, found = [], set()
    targets = ("urn:schemas-upnp-org:device:ZonePlayer:1", "urn:schemas-upnp-org:device:MediaRenderer:1")
    try:
        for address in interface_addresses():
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.bind((address, 0))
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(address))
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
                sock.setblocking(False)
                for target in targets:
                    packet = ('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\n'
                              'MX: 1\r\nST: {}\r\n\r\n').format(target).encode()
                    # Retry once: UDP discovery packets can be lost.
                    for _ in range(2):
                        sock.sendto(packet, ("239.255.255.250", 1900))
                sockets.append(sock)
            except OSError:
                sock.close()  # An adapter may disappear during enumeration.
        deadline = time.monotonic() + timeout
        while sockets:
            now = time.monotonic()
            if now >= deadline:
                break
            readable, _, _ = select.select(sockets, [], [], min(0.05, deadline - now))
            for sock in readable:
                try:
                    payload, address = sock.recvfrom(65536)
                    # MediaRenderer also returns TVs etc.; only probe Sonos responses.
                    if b"sonos" in payload.lower() or b"zoneplayer" in payload.lower():
                        if not found:
                            deadline = min(deadline, now + grace)
                        found.add(local_ip(address[0]))
                except (OSError, ValueError):
                    continue
        return found
    finally:
        for sock in sockets:
            sock.close()


def known_devices():
    try:
        values = json.loads(CACHE.read_text(encoding="utf-8"))
        if not isinstance(values, list):
            return set()
        result = set()
        for value in values[:64]:
            try:
                result.add(local_ip(value))
            except (ValueError, TypeError):
                pass
        return result
    except (OSError, ValueError):
        return set()


def remember_devices(addresses):
    try:
        temporary = CACHE.with_suffix(".tmp")
        temporary.write_text(json.dumps(sorted(addresses)[:64]), encoding="utf-8")
        temporary.replace(CACHE)
    except OSError:
        pass  # Discovery still works when the installation directory is read-only.


def local_ip(value):
    address = ipaddress.IPv4Address(value)
    if not address.is_private or address.is_loopback or address.is_unspecified or address.is_multicast or address.is_link_local:
        raise ValueError("Bitte eine private IPv4-Adresse des Sonos-Geräts eingeben")
    return str(address)


def field(xml, name, default=""):
    for element in xml.iter():
        if element.tag.split("}")[-1] == name:
            return element.text or default
    return default


def soap(ip, service, action, **values):
    ip = local_ip(ip)
    paths = {"AVTransport": "MediaRenderer", "RenderingControl": "MediaRenderer", "GroupRenderingControl": "MediaRenderer", "ZoneGroupTopology": "ZoneGroupTopology"}
    service_type = "urn:schemas-upnp-org:service:" + service + ":1"
    content = "".join("<{0}>{1}</{0}>".format(key, escape(str(value))) for key, value in values.items())
    body = ('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
            '<u:{0} xmlns:u="{1}">{2}</u:{0}></s:Body></s:Envelope>').format(action, service_type, content)
    path = "/{}/Control".format(service) if service == "ZoneGroupTopology" else "/{}/{}/Control".format(paths[service], service)
    request = urllib.request.Request("http://{}:1400{}".format(ip, path), data=body.encode(), headers={
        "Content-Type": 'text/xml; charset="utf-8"', "SOAPAction": '"{}#{}"'.format(service_type, action)
    })
    try:
        with HTTP.open(request, timeout=4) as response:
            return ET.fromstring(response.read(1024 * 1024))
    except urllib.error.HTTPError as error:
        detail = error.read(65536).decode("utf-8", "replace")
        raise RuntimeError("Sonos lehnt {} ab (HTTP {}). UPnP-Einstellung prüfen. {}".format(action, error.code, detail[-350:])) from error


def device(ip):
    ip = local_ip(ip)
    with HTTP.open("http://{}:1400/xml/device_description.xml".format(ip), timeout=3) as response:
        xml = ET.fromstring(response.read(1024 * 1024))
    if "sonos" not in field(xml, "manufacturer").lower():
        raise ValueError("Unter dieser Adresse wurde kein Sonos gefunden")
    return {"ip": ip, "name": field(xml, "roomName", field(xml, "friendlyName", ip))}


def volume(ip, value=None):
    values = {"InstanceID": 0}
    if value is not None:
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 100:
            raise ValueError("Lautstärke muss zwischen 0 und 100 liegen")
        soap(ip, "GroupRenderingControl", "SnapshotGroupVolume", **values)
        soap(ip, "GroupRenderingControl", "SetGroupVolume", DesiredVolume=value, **values)
        return value
    soap(ip, "GroupRenderingControl", "SnapshotGroupVolume", **values)
    return int(field(soap(ip, "GroupRenderingControl", "GetGroupVolume", **values), "CurrentVolume", "0"))


def topology(ip):
    xml = soap(ip, "ZoneGroupTopology", "GetZoneGroupState")
    return ET.fromstring(field(xml, "ZoneGroupState"))


def group_target(ip):
    # Always control the coordinator, preserving existing groups and stereo pairs.
    for group in topology(ip).iter("ZoneGroup"):
        members = list(group.iter("ZoneGroupMember"))
        if any(urllib.parse.urlparse(member.get("Location", "")).hostname == ip for member in members):
            coordinator = next((member for member in members if member.get("UUID") == group.get("Coordinator")), None)
            if coordinator is not None:
                return local_ip(urllib.parse.urlparse(coordinator.get("Location")).hostname)
    raise RuntimeError("Sonos-Gruppenkoordinator wurde nicht gefunden")


def room_groups(xml):
    """Expose logical rooms only: never satellites or invisible bonded players."""
    result = []
    for group in xml.iter("ZoneGroup"):
        members = []
        for member in group.findall("ZoneGroupMember"):
            if member.get("Invisible") == "1":
                continue
            members.append({"ip": local_ip(urllib.parse.urlparse(member.get("Location", "")).hostname),
                            "uuid": member.get("UUID", ""), "name": member.get("ZoneName", "Sonos")})
        coordinator = next((member for member in members if member["uuid"] == group.get("Coordinator")), None)
        if coordinator and all(member["uuid"] for member in members):
            result.append({"ip": coordinator["ip"], "members": members})
    return result


def set_group(ip, members, dissolve=False):
    """Set exact visible-room membership, with ip as the retained main room.

    Membership is checked against fresh topology before issuing any write.
    Bonded-zone APIs are deliberately never used. Network failures can leave a
    partial result, so only confirmed topology is reported as success.
    """
    ip = local_ip(ip)
    if not isinstance(members, list) or not 1 <= len(members) <= 64 or any(not isinstance(value, str) for value in members):
        raise ValueError("invalidGroupRooms")
    desired = {local_ip(value) for value in members}
    groups = room_groups(topology(ip))
    rooms = {member["ip"]: member for group in groups for member in group["members"]}
    if not isinstance(dissolve, bool) or ip not in desired or not desired <= rooms.keys() or (dissolve and desired != {ip}):
        raise ValueError("invalidGroupRooms")
    original = next(group for group in groups if any(member["ip"] == ip for member in group["members"]))
    deadline = time.monotonic() + 40

    def command(address, action, **values):
        if time.monotonic() >= deadline:
            raise TimeoutError("groupNotConfirmed")
        return soap(address, "AVTransport", action, InstanceID=0, **values)

    def wait_for(address, expected):
        until = min(deadline, time.monotonic() + 5)
        while time.monotonic() < until:
            current = room_groups(topology(address))
            if any(group["ip"] == address and {room["ip"] for room in group["members"]} == expected for group in current):
                return
            time.sleep(0.2)
        raise TimeoutError("groupNotConfirmed")

    try:
        current = {member["ip"] for member in original["members"]}
        if dissolve:
            for address in sorted(current - {original["ip"]}) + [original["ip"]]:
                command(address, "BecomeCoordinatorOfStandaloneGroup")
            for address in current:
                wait_for(address, {address})
            return discover(ip)
        if original["ip"] != ip:
            command(ip, "BecomeCoordinatorOfStandaloneGroup")
            wait_for(ip, {ip})
            current = {ip}
        for address in sorted(desired - current):
            # Detach just this room first, so its former group's other rooms
            # cannot accidentally follow it into the new group.
            command(address, "BecomeCoordinatorOfStandaloneGroup")
            wait_for(address, {address})
            command(address, "SetAVTransportURI", CurrentURI="x-rincon:" + rooms[ip]["uuid"], CurrentURIMetaData="")
        for address in sorted(current - desired):
            command(address, "BecomeCoordinatorOfStandaloneGroup")
        wait_for(ip, desired)
    except Exception as error:
        raise RuntimeError("groupChangeFailed: " + str(error)) from error
    return discover(ip)


KNOWN_WAIT = 1.0      # seconds a remembered address may stay silent once another speaker has answered
QUICK_FALLBACK = 0.6  # seconds before a quick search stops relying on remembered addresses alone


def group_entries(data, groups):
    """Rooms and groups of one topology answer, plus every member address it names."""
    visible = {item["ip"]: item["members"] for item in room_groups(groups)}
    entries, addresses = [], set()
    for group in groups.iter("ZoneGroup"):
        members = group.findall("ZoneGroupMember")
        coordinator = next((member for member in members if member.get("UUID") == group.get("Coordinator")), None)
        if coordinator is None:
            continue
        target = local_ip(urllib.parse.urlparse(coordinator.get("Location", "")).hostname)
        names = [member.get("ZoneName", "Sonos") for member in members if member.get("Invisible") != "1"]
        entries.append({"ip": target, "name": " + ".join(names) or data["name"], "members": visible.get(target, [])})
        for member in group.iter("ZoneGroupMember"):
            try:
                addresses.add(local_ip(urllib.parse.urlparse(member.get("Location", "")).hostname))
            except (ValueError, TypeError):
                pass
    return entries, addresses


def discover(manual="", quick=False):
    """Rooms and groups, each with its coordinator address and volume.

    A manual address is checked strictly and alone. Otherwise the remembered
    addresses are asked concurrently, alongside SSDP: one answer reveals the
    whole household, so a remembered address that no longer answers costs at
    most KNOWN_WAIT. quick=True (background refresh) skips SSDP as long as a
    remembered speaker answers.
    """
    if manual:
        ip = local_ip(manual)
        entries, addresses = group_entries(device(ip), topology(ip))
        for entry in entries:
            entry["volume"] = volume(entry["ip"])
        if entries:
            remember_devices(addresses | {ip})
        return sorted(entries, key=lambda item: item["name"].lower())

    answers = queue.Queue()

    def probe(ip):
        try:
            answers.put((ip, device(ip), topology(ip)))
        except Exception:
            answers.put((ip, None, None))

    def search():
        try:
            answers.put((None, ssdp_discover(), None))
        except Exception:
            answers.put((None, set(), None))

    def run(target, *args):
        threading.Thread(target=target, args=args, daemon=True).start()

    known = known_devices()
    started = time.monotonic()
    waiting = set(known)  # probes without an answer yet
    alive = set()         # addresses that answered SSDP: worth the full timeout
    for ip in sorted(known):
        run(probe, ip)
    searching = searched = not quick or not known
    if searching:
        run(search)
    found, covered, verified = [], set(), set()
    while True:
        unanswered = waiting - covered
        elapsed = time.monotonic() - started
        wait = 15
        if not searching:
            if not unanswered:
                if found or searched:
                    break
                searching = searched = True  # no remembered speaker answered
                run(search)
            elif found and not unanswered & alive:
                if elapsed >= KNOWN_WAIT:
                    break
                wait = KNOWN_WAIT - elapsed
        if not searched and not found:
            if elapsed >= QUICK_FALLBACK:
                searching = searched = True
                run(search)
            else:
                wait = QUICK_FALLBACK - elapsed
        try:
            ip, data, groups = answers.get(timeout=max(0.01, wait))
        except queue.Empty:
            continue
        if ip is None:
            searching = False
            for address in sorted(data - covered):
                alive.add(address)
                if address not in waiting:  # new, or a remembered address that failed before
                    waiting.add(address)
                    run(probe, address)
            continue
        waiting.discard(ip)
        if groups is None or ip in covered:
            continue
        try:
            entries, addresses = group_entries(data, groups)
        except Exception:
            continue
        found.append(entries)
        verified |= addresses | {ip}
        covered |= addresses | {ip}

    result = {entry["ip"]: entry for entries in found for entry in entries}

    def level(entry):
        try:
            entry["volume"] = volume(entry["ip"])
        except Exception:
            pass  # A group whose coordinator does not answer is left out.

    threads = [threading.Thread(target=level, args=(entry,), daemon=True) for entry in result.values()]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    result = [entry for entry in result.values() if "volume" in entry]
    if result:
        remember_devices(verified)
    return sorted(result, key=lambda item: item["name"].lower())


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


# Latency budget of the helper. Sonos adds its own radio buffer (seconds) on top;
# everything here only bounds how stale the audio is when it leaves this machine.
MP3_BYTES_PER_SECOND = 192000 // 8
PREROLL_BYTES = MP3_BYTES_PER_SECOND // 10   # newest ~100 ms handed to a connecting speaker
BACKLOG_BYTES = MP3_BYTES_PER_SECOND         # at most ~1 s queued for a speaker that reads slowly
SEND_BUFFER = 16384                          # kernel socket buffer for the stream, ~0.7 s
STALL_TIMEOUT = 10                           # seconds without progress before a speaker is dropped
UPLOAD_LIMIT = 192000                        # 1 s of 48 kHz stereo PCM per upload

_MP3_BITRATES = {  # kbit/s by header index, Layer III only
    3: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),
    2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160),
    0: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160),
}
_MP3_RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}


def mp3_frame_size(header):
    """Byte length of the MPEG Layer III frame starting with this header, or 0 if it is not one."""
    if len(header) < 4 or header[0] != 0xFF or header[1] & 0xE6 != 0xE2:
        return 0
    version, bitrate, rate = (header[1] >> 3) & 3, header[2] >> 4, (header[2] >> 2) & 3
    if version == 1 or not 0 < bitrate < 15 or rate == 3:
        return 0
    return (144 if version == 3 else 72) * _MP3_BITRATES[version][bitrate] * 1000 // _MP3_RATES[version][rate] + ((header[2] >> 1) & 1)


class Mp3Frames:
    """Cuts FFmpeg's byte stream into whole MP3 frames.

    A speaker can then join, and stale audio can be dropped, on frame
    boundaries only: the decoder never sees half a frame. No byte is ever
    removed or reordered here; unrecognised data is passed through unchanged.
    """

    def __init__(self):
        self.pending = b""

    def feed(self, data):
        self.pending += data
        frames = []
        while len(self.pending) >= 4:
            size = mp3_frame_size(self.pending)
            if not size:
                cut = self.pending.find(b"\xff", 1)
                size = cut if cut > 0 else len(self.pending)
            elif len(self.pending) < size:
                break
            frames.append(self.pending[:size])
            self.pending = self.pending[size:]
        return frames


class Listener:
    """Audio waiting for one speaker connection, bounded so it stays close to live.

    A speaker that reads too slowly loses the oldest whole frames instead of
    receiving audio that is seconds old; it is never disconnected from here.
    """

    def __init__(self, frames=(), limit=BACKLOG_BYTES):
        self.frames = collections.deque(frames)
        self.size = sum(len(frame) for frame in self.frames)
        self.limit, self.dropped = limit, 0
        self.changed = threading.Condition()

    def put(self, frame):
        with self.changed:
            self.frames.append(frame)
            self.size += len(frame)
            while self.size > self.limit and len(self.frames) > 1:
                self.size -= len(self.frames.popleft())
                self.dropped += 1
            self.changed.notify()

    def take(self, timeout):
        """Everything queued, as one block; b"" after the timeout."""
        with self.changed:
            if not self.frames:
                self.changed.wait(timeout)
            data = b"".join(self.frames)
            self.frames.clear()
            self.size = 0
            return data


class Session:
    def __init__(self, ip, ffmpeg, origin, notify):
        self.ip = group_target(local_ip(ip))
        self.origin, self.notify = origin, notify
        self.token = secrets.token_urlsafe(32)
        self.path = "/stream/" + secrets.token_urlsafe(24) + ".mp3"
        self.running = True
        self.ready = threading.Event()
        self.lock, self.control_lock, self.write_lock = threading.Lock(), threading.Lock(), threading.Lock()
        self.clients = set()
        self.recent = collections.deque()  # newest whole frames, at most PREROLL_BYTES
        self.last_audio = time.monotonic()
        self.error_tail = collections.deque(maxlen=10)
        self.process = subprocess.Popen([
            str(ffmpeg), "-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
            "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "48000", "-write_xing", "0", "-id3v2_version", "0",
            "-flush_packets", "1", "-f", "mp3", "pipe:1"
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        session = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            timeout = STALL_TIMEOUT  # also ends idle keep-alive connections
            disable_nagle_algorithm = True

            def reply(self, status, keep=False):
                # Only successful uploads keep their connection: the browser then reuses
                # one socket and one cached preflight instead of new ones per chunk.
                keep = keep and self.headers.get("Connection", "").lower() != "close"
                self.send_response(status)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "keep-alive" if keep else "close")
                if self.headers.get("Origin") == session.origin:
                    self.send_header("Access-Control-Allow-Origin", session.origin)
                    self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Session-Token")
                    self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
                    self.send_header("Access-Control-Max-Age", "7200")
                self.end_headers()
                self.close_connection = not keep

            def upload_allowed(self):
                return self.client_address[0] == "127.0.0.1" and self.headers.get("Origin") == session.origin and self.path == "/pcm"

            def do_OPTIONS(self):
                allowed = self.upload_allowed()
                self.reply(204 if allowed else 403, keep=allowed)

            def do_POST(self):
                self.connection.settimeout(5)
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= UPLOAD_LIMIT:
                        self.reply(400)
                        return
                    # Drain bounded request bodies before rejecting them. Closing with unread
                    # bytes can reset the connection on Windows and hide the HTTP status.
                    data = self.rfile.read(length)
                    if not self.upload_allowed() or not secrets.compare_digest(self.headers.get("X-Session-Token", ""), session.token):
                        self.reply(403)
                        return
                    if length % 4:
                        self.reply(400)
                        return
                    if len(data) != length or not session.running:
                        self.reply(410)
                        return
                    with session.write_lock:
                        session.process.stdin.write(data)
                        session.process.stdin.flush()
                    session.last_audio = time.monotonic()
                    self.reply(204, keep=True)
                except (OSError, ValueError):
                    self.reply(503)

            def do_GET(self):
                if self.path != session.path or self.client_address[0] != session.ip or not session.running:
                    self.reply(404)
                    return
                self.connection.settimeout(STALL_TIMEOUT)
                try:
                    # Keep the kernel from hoarding seconds of audio for a slow speaker;
                    # the bounded Listener then decides what is still worth sending.
                    self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SEND_BUFFER)
                except OSError:
                    pass
                with session.lock:
                    # A short live tail gives the speaker bytes immediately, starting on a frame.
                    client = Listener(session.recent)
                    session.clients.add(client)
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/mpeg")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.flush()
                    while session.running:
                        chunk = client.take(1)
                        if chunk:
                            self.wfile.write(chunk)
                            self.wfile.flush()
                except OSError:
                    pass
                finally:
                    with session.lock:
                        session.clients.discard(client)
                    self.close_connection = True

            def do_HEAD(self):
                if self.path != session.path or self.client_address[0] != session.ip or not session.running:
                    self.reply(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

        try:
            self.server = Server(("0.0.0.0", 0), Handler)
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                sock.connect((self.ip, 1400))
                address = sock.getsockname()[0]
            self.uri = "x-rincon-mp3radio://{}:{}{}".format(address, self.server.server_port, self.path)
            for target in (self.server.serve_forever, self.read_mp3, self.read_errors, self.play, self.watchdog):
                threading.Thread(target=target, daemon=True).start()
        except Exception:
            self.running = False
            self.process.kill()
            self.process.wait()
            raise

    def connection(self):
        return {"upload": "http://127.0.0.1:{}/pcm".format(self.server.server_port), "token": self.token}

    def read_errors(self):
        for line in self.process.stderr:
            self.error_tail.append(line.decode("utf-8", "replace").strip())

    def read_mp3(self):
        frames = Mp3Frames()
        while self.running:
            # read1 returns as soon as FFmpeg has flushed anything (one frame, ~24 ms);
            # it does not wait for the full size.
            chunk = self.process.stdout.read1(4096)
            if not chunk:
                if self.running:
                    self.notify(error="FFmpeg beendet: " + " ".join(self.error_tail))
                break
            for frame in frames.feed(chunk):
                self.forward(frame)

    def forward(self, frame):
        with self.lock:
            self.recent.append(frame)
            size = sum(len(item) for item in self.recent)
            while size > PREROLL_BYTES and len(self.recent) > 1:
                size -= len(self.recent.popleft())
            for client in self.clients:
                client.put(frame)
        self.ready.set()

    def play(self):
        if not self.ready.wait(12):
            if self.running:
                self.notify(error="Kein Audiosignal vom Browser empfangen")
            return
        try:
            with self.control_lock:
                if not self.running:
                    return
                soap(self.ip, "AVTransport", "SetAVTransportURI", InstanceID=0, CurrentURI=self.uri, CurrentURIMetaData="")
                soap(self.ip, "AVTransport", "Play", InstanceID=0, Speed=1)
            self.notify(status="Übertragung läuft")
        except Exception as error:
            if self.running:
                self.notify(error=str(error))

    def watchdog(self):
        while self.running:
            time.sleep(1)
            if time.monotonic() - self.last_audio > 15:
                self.notify(error="Audioverbindung zum Browser abgebrochen")
                return

    def close(self):
        if not self.running:
            return
        self.running = False
        self.ready.set()
        with self.control_lock:
            try:
                current = field(soap(self.ip, "AVTransport", "GetMediaInfo", InstanceID=0), "CurrentURI")
                # Do not stop music started by another controller in the meantime.
                if current == self.uri:
                    soap(self.ip, "AVTransport", "Stop", InstanceID=0)
            except Exception:
                pass
        self.process.kill()
        self.process.wait(timeout=5)
        self.server.shutdown()
        self.server.server_close()
        for pipe in (self.process.stdin, self.process.stdout, self.process.stderr):
            pipe.close()


def read_message(stream):
    header = stream.read(4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError("Unvollständiger Nachrichtenkopf")
    size = struct.unpack("<I", header)[0]
    if not 0 < size <= 65536:
        raise ValueError("Ungültige Nachrichtengröße")
    body = stream.read(size)
    if len(body) != size:
        raise ValueError("Unvollständige Nachricht")
    return json.loads(body)


def extension_origin(config, args=None):
    """Return the calling extension origin if config allows it.

    Newer installers write {"origins": [...]} so the unpacked development ID and
    a different Chrome Web Store item ID can both talk to the same helper.
    Older configs with a single {"origin": ...} still work.
    """
    values = config.get("origins")
    if not isinstance(values, list) or not values:
        values = [config.get("origin")]
    origins = {value.rstrip("/") for value in values if isinstance(value, str) and value}
    arguments = sys.argv[1:] if args is None else args
    caller = str(arguments[0]).rstrip("/") if arguments else ""
    if caller not in origins:
        raise ValueError("Nicht erlaubte Erweiterung")
    return caller


def main():
    if sys.argv[1:] == ["--self-test"]:
        print(json.dumps({"version": "0.1.0", "standalone": bool(getattr(sys, "frozen", False))}))
        return
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    config = json.loads((ROOT / "config.json").read_text(encoding="utf-8-sig"))
    origin = extension_origin(config)
    output_lock = threading.Lock()

    def emit(message):
        data = json.dumps(message, ensure_ascii=False).encode("utf-8")
        with output_lock:
            sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
            sys.stdout.buffer.flush()

    def notify(**event):
        emit({"event": True, **event})

    session = None
    try:
        while True:
            request = read_message(sys.stdin.buffer)
            if request is None:
                break
            try:
                kind = request["type"]
                if kind == "discover":
                    result = discover(request.get("ip", ""), quick=request.get("quick") is True)
                elif kind == "set-group":
                    if session:
                        raise ValueError("groupWhileStreaming")
                    result = set_group(request["ip"], request.get("members"), request.get("dissolve", False))
                elif kind == "volume":
                    result = volume(local_ip(request["ip"]), request["volume"])
                elif kind == "start":
                    if session:
                        raise ValueError("Übertragung läuft bereits")
                    session = Session(request["ip"], ffmpeg_path(config), origin, notify)
                    result = session.connection()
                elif kind == "stop":
                    if session:
                        session.close()
                        session = None
                    result = True
                elif kind == "ping":
                    result = {"version": "0.1.0", "standalone": bool(getattr(sys, "frozen", False))}
                else:
                    raise ValueError("Unbekannter Befehl")
                emit({"id": request["id"], "result": result})
            except Exception as error:
                emit({"id": request.get("id"), "error": str(error)})
    finally:
        if session:
            session.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
