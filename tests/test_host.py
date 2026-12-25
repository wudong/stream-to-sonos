import io
import json
import math
import os
import queue
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch, MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "helper"))
import host


class ProtocolTests(unittest.TestCase):
    def test_frozen_runtime_uses_executable_directory_for_mutable_files(self):
        with patch.object(host.sys, "frozen", True, create=True), patch.object(host.sys, "executable", str(Path.cwd() / "bundle" / "sonos-host.exe")):
            self.assertEqual(host.runtime_root(), Path.cwd() / "bundle")
    def test_native_framing_unicode_eof_and_truncation(self):
        data = json.dumps({"type": "discover", "name": "Küche"}, ensure_ascii=False).encode()
        self.assertEqual(host.read_message(io.BytesIO(struct.pack("<I", len(data)) + data))["name"], "Küche")
        self.assertIsNone(host.read_message(io.BytesIO()))
        for value in [b"x", struct.pack("<I", 70000), struct.pack("<I", 5) + b"{}"]:
            with self.assertRaises(ValueError):
                host.read_message(io.BytesIO(value))

    def test_only_private_sonos_addresses(self):
        self.assertEqual(host.local_ip("192.168.178.42"), "192.168.178.42")
        for value in ["127.0.0.1", "0.0.0.0", "8.8.8.8", "239.255.255.250", "https://example.org", "169.254.1.1"]:
            with self.assertRaises(ValueError):
                host.local_ip(value)

    def test_group_coordinator_selected(self):
        xml = ET.fromstring('<ZoneGroups><ZoneGroup Coordinator="A"><ZoneGroupMember UUID="B" Location="http://192.168.1.3:1400/x"/><ZoneGroupMember UUID="A" Location="http://192.168.1.2:1400/x"/></ZoneGroup></ZoneGroups>')
        with patch.object(host, "topology", return_value=xml):
            self.assertEqual(host.group_target("192.168.1.3"), "192.168.1.2")

    def test_helper_allows_manifest_key_and_store_origins(self):
        config = {"origins": ["chrome-extension://dpdoiohoioboehbhnnkoogibhgiikigd", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"]}
        self.assertEqual(host.extension_origin(config, ["chrome-extension://dpdoiohoioboehbhnnkoogibhgiikigd/"]), "chrome-extension://dpdoiohoioboehbhnnkoogibhgiikigd")
        self.assertEqual(host.extension_origin(config, ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"]), "chrome-extension://abcdefghijklmnopabcdefghijklmnop")
        for arguments in ([], ["chrome-extension://cccccccccccccccccccccccccccccccc"], ["http://evil.test"]):
            with self.assertRaises(ValueError):
                host.extension_origin(config, arguments)
        # Older installs with a single "origin" field keep working.
        self.assertEqual(host.extension_origin({"origin": "chrome-extension://old"}, ["chrome-extension://old/"]), "chrome-extension://old")

    def test_volume_rejects_invalid_values_without_network(self):
        for value in [-1, 101, True, 3.5, "35"]:
            with self.assertRaises(ValueError):
                host.volume("192.168.1.2", value)


class DiscoveryTests(unittest.TestCase):
    def test_interface_addresses_exclude_loopback_and_link_local(self):
        addresses = ["192.168.0.186", "192.168.1.112", "172.27.0.1", "169.254.1.1", "127.0.0.1", "192.168.0.186"]
        entries = [(host.socket.AF_INET, host.socket.SOCK_DGRAM, 0, "", (address, 0)) for address in addresses]
        with patch.object(host.socket, "getaddrinfo", return_value=entries), patch.object(host, "posix_addresses", return_value=[]):
            self.assertEqual(host.interface_addresses(), ["172.27.0.1", "192.168.0.186", "192.168.1.112"])

    def test_posix_interfaces_supplement_unresolvable_host_name(self):
        listing = b"lo0: flags=8049\n\tinet 127.0.0.1 netmask 0xff000000\nen1: flags=8863\n\tinet 192.168.0.11 netmask 0xffffff00\n\tinet6 fe80::1%en1\nen5:\n\tinet 169.254.9.9 netmask 0xffff0000\n"
        sock = MagicMock()
        sock.__enter__.return_value.getsockname.return_value = ("10.0.0.5", 50000)
        with patch.object(host.os, "name", "posix"), patch.object(host.socket, "getaddrinfo", side_effect=host.socket.gaierror), \
                patch.object(host.socket, "socket", return_value=sock), \
                patch.object(host.subprocess, "run", return_value=MagicMock(stdout=listing)):
            self.assertEqual(host.interface_addresses(), ["10.0.0.5", "192.168.0.11"])
        sock.__enter__.return_value.sendto.assert_not_called()
        with patch.object(host.os, "name", "nt"):
            self.assertEqual(host.posix_addresses(), [])

    def test_ffmpeg_path_is_portable_and_keeps_windows_bundle(self):
        with patch.object(host.os, "name", "nt"):
            self.assertEqual(host.ffmpeg_path({}), host.ROOT / "ffmpeg.exe")
        with tempfile.TemporaryDirectory() as folder, patch.object(host.os, "name", "posix"), patch.object(host, "ROOT", Path(folder)):
            self.assertEqual(host.ffmpeg_path({"ffmpeg": "/custom/ffmpeg"}), Path("/custom/ffmpeg"))
            with patch.object(host.shutil, "which", return_value=None), patch.object(host.os, "access", return_value=False):
                with self.assertRaises(RuntimeError):
                    host.ffmpeg_path({})
            local = Path(folder) / "ffmpeg"
            local.write_text("#!/bin/sh\n")
            local.chmod(0o700)
            self.assertEqual(host.ffmpeg_path({}), local)

    def test_ssdp_binds_each_adapter_and_filters_non_sonos_replies(self):
        sockets = [MagicMock(), MagicMock()]
        sockets[0].recvfrom.return_value = (b"HTTP/1.1 200 OK\r\nSERVER: Sonos\r\n", ("192.168.0.43", 1900))
        sockets[1].recvfrom.return_value = (b"HTTP/1.1 200 OK\r\nSERVER: Television\r\n", ("192.168.1.20", 1900))
        with patch.object(host, "interface_addresses", return_value=["192.168.0.186", "192.168.1.112"]), \
                patch.object(host.socket, "socket", side_effect=sockets), \
                patch.object(host.select, "select", return_value=(sockets, [], [])), \
                patch.object(host.time, "monotonic", side_effect=[0, 0, 0, 10]):
            self.assertEqual(host.ssdp_discover(), {"192.168.0.43"})
        for sock, address in zip(sockets, ["192.168.0.186", "192.168.1.112"]):
            sock.bind.assert_called_once_with((address, 0))
            self.assertEqual(sock.sendto.call_count, 4)
            self.assertIn(unittest.mock.call(host.socket.IPPROTO_IP, host.socket.IP_MULTICAST_IF, host.socket.inet_aton(address)), sock.setsockopt.call_args_list)
            sock.close.assert_called_once()

    def test_verified_manual_seed_survives_host_restart_and_blocked_multicast(self):
        groups = ET.fromstring('<ZoneGroups><ZoneGroup Coordinator="A"><ZoneGroupMember UUID="A" ZoneName="Room" Location="http://192.168.0.43:1400/x"/></ZoneGroup></ZoneGroups>')
        with tempfile.TemporaryDirectory() as folder, patch.object(host, "CACHE", Path(folder) / "known-devices.json"), \
                patch.object(host, "ssdp_discover", return_value=set()), \
                patch.object(host, "device", return_value={"name": "Room"}), \
                patch.object(host, "topology", return_value=groups), \
                patch.object(host, "volume", return_value=33):
            manual = host.discover("192.168.0.43")
            self.assertEqual(host.known_devices(), {"192.168.0.43"})
            self.assertEqual(host.discover(), manual)


class FastDiscoveryTests(unittest.TestCase):
    """Two households: A (192.168.0.43, .44 grouped) and B (192.168.0.60)."""
    HOME = ('<ZoneGroups><ZoneGroup Coordinator="A">'
            '<ZoneGroupMember UUID="A" ZoneName="Den" Location="http://192.168.0.43:1400/x"/>'
            '<ZoneGroupMember UUID="B" ZoneName="Office" Location="http://192.168.0.44:1400/x"/></ZoneGroup>'
            '<ZoneGroup Coordinator="C"><ZoneGroupMember UUID="C" ZoneName="Attic" Location="http://192.168.0.45:1400/x"/></ZoneGroup></ZoneGroups>')
    OTHER = '<ZoneGroups><ZoneGroup Coordinator="Z"><ZoneGroupMember UUID="Z" ZoneName="Shed" Location="http://192.168.0.60:1400/x"/></ZoneGroup></ZoneGroups>'

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.dead, self.hang, self.probed, self.searches = set(), threading.Event(), [], []
        self.addCleanup(self.hang.set)
        self.ssdp = set()
        for name, value in [("CACHE", Path(self.folder.name) / "known-devices.json"), ("device", self.device),
                            ("topology", self.topology), ("volume", self.volume), ("ssdp_discover", self.search)]:
            patcher = patch.object(host, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def device(self, ip):
        self.probed.append(ip)
        if ip in self.dead:
            self.hang.wait(5)  # like a powered-off speaker: no answer until the timeout
            raise OSError("timed out")
        return {"ip": ip, "name": "Sonos"}

    def topology(self, ip):
        return ET.fromstring(self.OTHER if ip == "192.168.0.60" else self.HOME)

    def volume(self, ip):
        if ip in self.dead:
            raise OSError("timed out")
        return int(ip.rsplit(".", 1)[1])

    def search(self):
        self.searches.append(time.monotonic())
        return set(self.ssdp)

    def names(self, result):
        return [(item["name"], item["ip"], item["volume"]) for item in result]

    def test_ssdp_returns_shortly_after_the_first_sonos_answer_and_keeps_the_timeout_without_one(self):
        self.addCleanup(patch.stopall)
        patch.stopall()  # the real ssdp_discover, with a scripted clock and network

        def run(answers):
            clock, sock = [100.0], MagicMock()

            def select(sockets, _, __, timeout):
                clock[0] += timeout
                due = [item for item in answers if item[0] <= clock[0] - 100]
                if due:
                    answers.remove(due[0])
                    sock.recvfrom.return_value = due[0][1:]
                    return sockets, [], []
                return [], [], []

            with patch.object(host, "interface_addresses", return_value=["192.168.0.186"]), \
                    patch.object(host.socket, "socket", return_value=sock), \
                    patch.object(host.select, "select", side_effect=select), \
                    patch.object(host.time, "monotonic", side_effect=lambda: clock[0]):
                found = host.ssdp_discover()
            sock.close.assert_called_once()
            return found, round(clock[0] - 100, 2)

        sonos = lambda ip: (b"HTTP/1.1 200 OK\r\nSERVER: Linux UPnP/1.0 Sonos/70.3\r\n", (ip, 1900))
        tv = (b"HTTP/1.1 200 OK\r\nSERVER: Television\r\n", ("192.168.0.9", 1900))
        self.assertEqual(run([]), (set(), 3.0))                                 # nothing answers: full timeout
        self.assertEqual(run([(0.4, *tv)]), (set(), 3.0))                       # other devices do not end the search
        found, seconds = run([(0.2, *sonos("192.168.0.43")), (0.35, *sonos("192.168.0.60")), (2.0, *sonos("192.168.0.99"))])
        self.assertEqual(found, {"192.168.0.43", "192.168.0.60"})               # answers inside the grace period count
        self.assertLessEqual(seconds, 0.6)
        found, seconds = run([(2.9, *sonos("192.168.0.43"))])
        self.assertEqual((found, seconds), ({"192.168.0.43"}, 3.0))             # the grace never extends the timeout

    def test_quick_search_asks_remembered_speakers_only_and_one_answer_reveals_every_room(self):
        host.remember_devices({"192.168.0.44"})
        started = time.monotonic()
        result = host.discover(quick=True)
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertEqual(self.names(result), [("Attic", "192.168.0.45", 45), ("Den + Office", "192.168.0.43", 43)])
        self.assertEqual([room["name"] for room in result[1]["members"]], ["Den", "Office"])
        self.assertEqual(self.searches, [])                                     # no SSDP wait at all
        self.assertEqual(self.probed, ["192.168.0.44"])                         # not one request per room
        self.assertEqual(host.known_devices(), {"192.168.0.43", "192.168.0.44", "192.168.0.45"})

    def test_stale_remembered_address_neither_blocks_the_search_nor_stays_remembered(self):
        host.remember_devices({"192.168.0.44", "192.168.0.200", "192.168.0.201"})
        self.dead = {"192.168.0.200", "192.168.0.201"}
        for quick in (True, False):
            self.ssdp = set() if quick else {"192.168.0.43"}
            started = time.monotonic()
            with patch.object(host, "KNOWN_WAIT", 0.2):
                result = host.discover(quick=quick)
            self.assertLess(time.monotonic() - started, 1.0)                    # far below the 3 s connect timeout
            self.assertEqual(len(result), 2)
            self.assertEqual(host.known_devices(), {"192.168.0.43", "192.168.0.44", "192.168.0.45"})
            host.remember_devices({"192.168.0.44", "192.168.0.200"})

    def test_quick_search_falls_back_to_ssdp_when_no_remembered_speaker_answers(self):
        host.remember_devices({"192.168.0.200"})                                # the only speaker got a new address
        self.dead, self.ssdp = {"192.168.0.200"}, {"192.168.0.43"}
        started = time.monotonic()
        with patch.object(host, "QUICK_FALLBACK", 0.1), patch.object(host, "KNOWN_WAIT", 0.2):
            result = host.discover(quick=True)
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertEqual(len(self.searches), 1)
        self.assertEqual(len(result), 2)
        self.assertEqual(host.known_devices(), {"192.168.0.43", "192.168.0.44", "192.168.0.45"})
        # Nothing remembered and nothing found: an empty list, and the cache is left alone.
        host.CACHE.unlink()
        self.ssdp = set()
        self.assertEqual(host.discover(quick=True), [])
        self.assertEqual(host.discover(), [])
        self.assertFalse(host.CACHE.exists())

    def test_full_search_merges_ssdp_with_remembered_speakers_and_finds_other_households(self):
        host.remember_devices({"192.168.0.43"})
        self.ssdp = {"192.168.0.44", "192.168.0.60"}                            # .44 is already covered by .43's topology
        result = host.discover()
        self.assertEqual(self.names(result), [("Attic", "192.168.0.45", 45), ("Den + Office", "192.168.0.43", 43), ("Shed", "192.168.0.60", 60)])
        self.assertEqual(len(self.searches), 1)
        self.assertEqual(host.known_devices(), {"192.168.0.43", "192.168.0.44", "192.168.0.45", "192.168.0.60"})
        # Both households are remembered, so the quick search keeps finding both.
        self.searches.clear()
        self.assertEqual(len(host.discover(quick=True)), 3)
        self.assertEqual(self.searches, [])

    def test_group_with_silent_coordinator_is_left_out_without_losing_the_others(self):
        host.remember_devices({"192.168.0.44"})
        self.dead = {"192.168.0.45"}
        self.assertEqual(self.names(host.discover(quick=True)), [("Den + Office", "192.168.0.43", 43)])

    def test_manual_address_is_checked_alone_and_strictly(self):
        host.remember_devices({"192.168.0.44"})
        self.ssdp = {"192.168.0.43"}
        self.probed.clear()
        self.assertEqual(self.names(host.discover("192.168.0.60")), [("Shed", "192.168.0.60", 60)])
        self.assertEqual((self.probed, self.searches), (["192.168.0.60"], []))  # no SSDP, no remembered address
        with patch.object(host, "device", side_effect=ValueError("Unter dieser Adresse wurde kein Sonos gefunden")):
            with self.assertRaises(ValueError):
                host.discover("192.168.0.61")
        for value in ["8.8.8.8", "example.org", "127.0.0.1"]:
            with self.assertRaises(ValueError):
                host.discover(value)
        with patch.object(host, "volume", side_effect=RuntimeError("Sonos lehnt GetGroupVolume ab")):
            with self.assertRaises(RuntimeError):
                host.discover("192.168.0.60")                                   # never a silently partial answer
        self.assertEqual(host.known_devices(), {"192.168.0.60"})

    def test_native_request_passes_the_quick_flag_only_when_true(self):
        def message(value):
            data = json.dumps(value).encode()
            return struct.pack("<I", len(data)) + data
        requests = message({"id": 1, "type": "discover", "ip": "", "quick": True}) + message({"id": 2, "type": "discover"}) \
            + message({"id": 3, "type": "discover", "ip": "192.168.0.60", "quick": "yes"})
        stdin, stdout = MagicMock(), MagicMock()
        stdin.buffer, stdout.buffer = io.BytesIO(requests), io.BytesIO()
        stdin.fileno.return_value = stdout.fileno.return_value = 0
        (Path(self.folder.name) / "config.json").write_text(json.dumps({"origin": "chrome-extension://abc"}))
        with patch.object(host, "ROOT", Path(self.folder.name)), patch.object(host.sys, "argv", ["host.py", "chrome-extension://abc/"]), \
                patch.object(host.sys, "stdin", stdin), patch.object(host.sys, "stdout", stdout), \
                patch.object(host, "discover", return_value=[]) as discover:
            host.main()
        self.assertEqual(discover.call_args_list, [unittest.mock.call("", quick=True), unittest.mock.call("", quick=False),
                                                   unittest.mock.call("192.168.0.60", quick=False)])


class LatencyTests(unittest.TestCase):
    FRAME = bytes([0xFF, 0xFB, 0xB4, 0x00])  # MPEG-1 Layer III, 192 kbit/s, 48 kHz: 576 bytes

    def frame(self, fill):
        return self.FRAME + bytes([fill]) * 572

    def test_mp3_frame_sizes(self):
        self.assertEqual(host.mp3_frame_size(self.FRAME), 576)
        self.assertEqual(host.mp3_frame_size(bytes([0xFF, 0xFB, 0x92, 0x00])), 418)   # 128 kbit/s, 44.1 kHz, padded
        self.assertEqual(host.mp3_frame_size(bytes([0xFF, 0xF3, 0x84, 0x00])), 192)   # MPEG-2, 64 kbit/s, 24 kHz
        for header in [b"", b"\xff\xfb", b"ID3\x04", bytes([0xFF, 0xFB, 0xF4, 0]), bytes([0xFF, 0xFB, 0x04, 0]),
                       bytes([0xFF, 0xFB, 0xBC, 0]), bytes([0xFF, 0xFD, 0xB4, 0]), bytes([0xFF, 0xEB, 0xB4, 0])]:
            self.assertEqual(host.mp3_frame_size(header), 0)

    def test_stream_is_cut_into_whole_frames_without_losing_bytes(self):
        stream = b"".join(self.frame(index) for index in range(1, 9))
        for step in (1, 7, 575, 576, 577, 4096):
            frames, out = host.Mp3Frames(), []
            for start in range(0, len(stream), step):
                out += frames.feed(stream[start:start + step])
            self.assertEqual(out, [self.frame(index) for index in range(1, 9)], step)
        # Unknown data is forwarded unchanged and the next frame is found again.
        frames = host.Mp3Frames()
        out = frames.feed(b"junk-bytes" + stream[:576 * 2])
        self.assertEqual(b"".join(out), b"junk-bytes" + stream[:576 * 2])
        self.assertEqual(out[-2:], [self.frame(1), self.frame(2)])
        # A frame is forwarded the moment its last byte arrives, not later.
        frames = host.Mp3Frames()
        self.assertEqual(frames.feed(stream[:575]), [])
        self.assertEqual(frames.feed(stream[575:576]), [self.frame(1)])

    def test_slow_speaker_loses_oldest_frames_and_stays_connected(self):
        listener = host.Listener([self.frame(1)], limit=576 * 3)
        for index in range(2, 8):
            listener.put(self.frame(index))
        self.assertEqual(listener.dropped, 4)
        self.assertEqual(listener.take(0), b"".join(self.frame(index) for index in (5, 6, 7)))  # live tail, whole frames
        self.assertEqual(listener.take(0.01), b"")
        self.assertEqual(listener.size, 0)
        waiting = threading.Timer(0.05, listener.put, [self.frame(9)])
        waiting.start()
        started = time.monotonic()
        self.assertEqual(listener.take(5), self.frame(9))  # woken at once, not polled
        self.assertLess(time.monotonic() - started, 2)
        waiting.join()
        self.assertLessEqual(host.BACKLOG_BYTES, host.MP3_BYTES_PER_SECOND)
        self.assertLessEqual(host.PREROLL_BYTES, host.MP3_BYTES_PER_SECOND // 5)

    def test_uploads_reuse_one_connection_and_speaker_joins_near_live(self):
        import http.client
        import shutil
        import socket
        ffmpeg = os.environ.get("SONOS_TEST_FFMPEG", shutil.which("ffmpeg"))
        if not ffmpeg:
            self.skipTest("FFmpeg nicht installiert")
        origin = "chrome-extension://test"
        with patch.object(host, "group_target", return_value="127.0.0.1"), patch.object(host, "soap", return_value=ET.fromstring("<r/>")):
            session = host.Session("192.168.1.2", ffmpeg, origin, lambda **event: None)
        try:
            port = session.server.server_port
            headers = {"Origin": origin, "X-Session-Token": session.token, "Content-Type": "application/octet-stream"}
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            connection.request("OPTIONS", "/pcm", headers={"Origin": origin, "Access-Control-Request-Method": "POST"})
            response = connection.getresponse()
            response.read()
            self.assertEqual(response.status, 204)
            self.assertEqual(response.getheader("Access-Control-Allow-Origin"), origin)
            self.assertGreaterEqual(int(response.getheader("Access-Control-Max-Age")), 600)  # preflight is cached
            local = connection.sock.getsockname()
            pcm = os.urandom(2400 * 4)  # one 50 ms worklet chunk
            started = time.monotonic()
            for index in range(30):
                time.sleep(max(0, started + (index + 1) * 0.05 - time.monotonic()))
                connection.request("POST", "/pcm", body=pcm, headers=headers)
                response = connection.getresponse()
                response.read()
                self.assertEqual(response.status, 204)
                self.assertEqual(response.getheader("Connection"), "keep-alive")
                if index == 5:
                    # Audio is forwarded frame by frame: the first MP3 exists long before 4096 bytes pile up.
                    self.assertTrue(session.ready.wait(0.5))
            self.assertEqual(connection.sock.getsockname(), local)  # still the first socket
            # Rejected requests never keep a connection, and say nothing about CORS to other origins.
            for method, extra, status in [("OPTIONS", {"Origin": "http://evil.test"}, 403), ("POST", {"X-Session-Token": "bad"}, 403),
                                          ("POST", {"Origin": "http://evil.test"}, 403)]:
                other = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                other.request(method, "/pcm", body=None if method == "OPTIONS" else pcm, headers={**headers, **extra})
                response = other.getresponse()
                response.read()
                self.assertEqual((response.status, response.getheader("Connection")), (status, "close"))
                if extra.get("Origin"):
                    self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
                other.close()
            other = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            other.request("POST", "/pcm?token=" + session.token, body=pcm, headers={"Origin": origin})
            self.assertEqual(other.getresponse().status, 403)  # the token is accepted in the header only
            other.close()
            # A speaker joining 1.5 s into the stream gets only a short live tail, starting on a frame.
            with session.lock:
                self.assertLessEqual(sum(len(frame) for frame in session.recent), host.PREROLL_BYTES)
                self.assertTrue(all(host.mp3_frame_size(frame) == len(frame) for frame in session.recent))
            speaker = socket.create_connection(("127.0.0.1", port), timeout=5)
            speaker.sendall("GET {} HTTP/1.1\r\nHost: x\r\n\r\n".format(session.path).encode())
            speaker.settimeout(0.3)
            data = b""
            try:
                while True:
                    data += speaker.recv(65536)
            except socket.timeout:
                pass
            head, _, body = data.partition(b"\r\n\r\n")
            self.assertIn(b"200", head.split(b"\r\n")[0])
            self.assertTrue(0 < len(body) <= host.PREROLL_BYTES + 2 * 576, len(body))
            self.assertEqual(host.mp3_frame_size(body), 576)
            # New audio then reaches the speaker within a fraction of a second.
            speaker.settimeout(2)
            sent = time.monotonic()
            for _ in range(4):
                connection.request("POST", "/pcm", body=pcm, headers=headers)
                connection.getresponse().read()
            self.assertTrue(speaker.recv(65536))
            self.assertLess(time.monotonic() - sent, 1)
            speaker.close()
            connection.close()
        finally:
            session.close()


class StreamTests(unittest.TestCase):
    def test_real_ffmpeg_stream_auth_playback_and_cleanup(self):
        import shutil
        decoder = shutil.which("ffmpeg")
        ffmpeg = os.environ.get("SONOS_TEST_FFMPEG", decoder)
        if not ffmpeg or not decoder:
            self.skipTest("FFmpeg nicht installiert")
        events, calls = queue.Queue(), []
        def soap(ip, service, action, **values):
            calls.append((action, values))
            # Another controller has taken over: close must not stop its music.
            return ET.fromstring("<result><CurrentURI>http://other/music.mp3</CurrentURI></result>")
        with patch.object(host, "group_target", return_value="127.0.0.1"), patch.object(host, "soap", side_effect=soap):
            session = host.Session("192.168.1.2", ffmpeg, "chrome-extension://test", lambda **event: events.put(event))
            process = session.process
            connection = session.connection()
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                def upload(data, token=connection["token"], origin="chrome-extension://test"):
                    request = urllib.request.Request(connection["upload"], data=data, headers={"Origin": origin, "X-Session-Token": token, "Content-Type": "application/octet-stream"})
                    return opener.open(request, timeout=5)
                for token, origin in [("bad", "chrome-extension://test"), (connection["token"], "http://evil.test")]:
                    with self.assertRaises(urllib.error.HTTPError) as error:
                        upload(b"\x00" * 4, token, origin)
                    self.assertEqual(error.exception.code, 403)
                with self.assertRaises(urllib.error.HTTPError) as error:
                    upload(b"123")
                self.assertEqual(error.exception.code, 400)
                pcm = b"".join(struct.pack("<hh", int(math.sin(i * 2 * math.pi * 440 / 48000) * 12000), int(math.sin(i * 2 * math.pi * 440 / 48000) * 12000)) for i in range(9600))
                for _ in range(3):
                    with upload(pcm) as response:
                        self.assertEqual(response.status, 204)
                self.assertTrue(session.ready.wait(5))
                self.assertEqual(events.get(timeout=5)["status"], "Übertragung läuft")
                uri = "http://127.0.0.1:{}{}".format(session.server.server_port, session.path)
                with opener.open(uri, timeout=5) as response:
                    self.assertEqual(response.headers["Content-Type"], "audio/mpeg")
                    chunks = [response.read(2048)]
                    for _ in range(12):
                        with upload(pcm):
                            pass
                        chunks.append(response.read(2048))
                with tempfile.TemporaryDirectory() as folder:
                    file = Path(folder) / "test.mp3"
                    file.write_bytes(b"".join(chunks))
                    decoded = subprocess.run([decoder, "-v", "error", "-i", str(file), "-f", "s16le", "-"], capture_output=True, timeout=10)
                    self.assertEqual(decoded.returncode, 0, decoded.stderr.decode())
                    self.assertGreater(len(decoded.stdout), 48000)
                self.assertIn("SetAVTransportURI", [call[0] for call in calls])
                self.assertIn("Play", [call[0] for call in calls])
            finally:
                session.close()
            self.assertIsNotNone(process.poll())
            self.assertNotIn("Stop", [call[0] for call in calls])
            session.close()  # idempotent cleanup


if __name__ == "__main__":
    unittest.main()
