import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "install-mac.sh"
MANIFEST_ID = "dpdoiohoioboehbhnnkoogibhgiikigd"
OTHER_STORE_ID = "abcdefghijklmnopabcdefghijklmnop"


@unittest.skipUnless(sys.platform == "darwin", "macOS installer tests run on macOS only")
class MacInstallerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ffmpeg = os.environ.get("SONOS_TEST_FFMPEG") or shutil.which("ffmpeg")
        if not cls.ffmpeg:
            raise unittest.SkipTest("FFmpeg is required for installer tests")

    def run_installer(self, home, *arguments, check=True):
        environment = os.environ.copy()
        environment["HOME"] = str(home)
        environment["PYTHON"] = sys.executable
        environment["FFMPEG"] = self.ffmpeg
        return subprocess.run(
            ["bash", str(SCRIPT), *arguments],
            env=environment, check=check, capture_output=True, text=True, timeout=60,
        )

    def install_paths(self, home):
        root = pathlib.Path(home) / "Library" / "Application Support" / "SonosTabAudio"
        manifest = pathlib.Path(home) / "Library" / "Application Support" / "Google" / "Chrome" / "NativeMessagingHosts" / "de.local.sonos.json"
        return root, manifest

    def test_default_unpacked_mode_keeps_development_flow(self):
        with tempfile.TemporaryDirectory(prefix="sonos installer ") as home:
            result = self.run_installer(home)
            self.assertIn("Load unpacked", result.stdout)
            self.assertIn("Extension ID:       " + MANIFEST_ID, result.stdout)
            root, manifest_path = self.install_paths(home)
            self.assertTrue((root / "host.py").is_file())
            self.assertTrue((root / "sonos-host").is_file())
            self.assertTrue((root / "extension" / "manifest.json").is_file())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["allowed_origins"], [f"chrome-extension://{MANIFEST_ID}/"])
            config = json.loads((root / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["origins"], [f"chrome-extension://{MANIFEST_ID}"])

    def test_store_mode_installs_helper_only_and_does_not_tell_load_unpacked(self):
        with tempfile.TemporaryDirectory(prefix="sonos installer ") as home:
            result = self.run_installer(home, "--store")
            self.assertNotIn("Load unpacked", result.stdout)
            self.assertIn("Chrome Web Store", result.stdout)
            root, manifest_path = self.install_paths(home)
            self.assertTrue((root / "host.py").is_file())
            self.assertFalse((root / "extension").exists())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["allowed_origins"], [f"chrome-extension://{MANIFEST_ID}/"])
            config = json.loads((root / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["origins"], [f"chrome-extension://{MANIFEST_ID}"])

    def test_helper_only_alias_and_different_store_id_allow_both_origins(self):
        with tempfile.TemporaryDirectory(prefix="sonos installer ") as home:
            result = self.run_installer(home, "--helper-only", f"--store-extension-id={OTHER_STORE_ID}")
            self.assertNotIn("Load unpacked", result.stdout)
            self.assertIn("Development ID:     " + MANIFEST_ID, result.stdout)
            self.assertIn("Store ID:           " + OTHER_STORE_ID, result.stdout)
            root, manifest_path = self.install_paths(home)
            self.assertFalse((root / "extension").exists())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["allowed_origins"], [
                f"chrome-extension://{MANIFEST_ID}/",
                f"chrome-extension://{OTHER_STORE_ID}/",
            ])
            config = json.loads((root / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["origins"], [
                f"chrome-extension://{MANIFEST_ID}",
                f"chrome-extension://{OTHER_STORE_ID}",
            ])

    def test_invalid_store_id_and_unknown_option_fail_cleanly(self):
        with tempfile.TemporaryDirectory(prefix="sonos installer ") as home:
            bad = self.run_installer(home, "--store", "--store-extension-id", "not-an-id", check=False)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("32 letters a-p", bad.stderr)
            unknown = self.run_installer(home, "--nope", check=False)
            self.assertNotEqual(unknown.returncode, 0)
            self.assertIn("Unknown option", unknown.stderr)


class InstallerStaticTests(unittest.TestCase):
    def test_script_documents_store_and_development_modes(self):
        text = SCRIPT.read_text(encoding="utf-8")
        for flag in ("--store", "--helper-only", "--unpacked", "--store-extension-id", "--help"):
            self.assertIn(flag, text)
        self.assertIn("allowed_origins", text)
        self.assertIn("origins", text)


if __name__ == "__main__":
    unittest.main()
