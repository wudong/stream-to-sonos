import hashlib
import json
import pathlib
import struct
import subprocess
import tempfile
import unittest
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
ASSETS = ROOT / "chrome-web-store" / "assets"


def png_size(path):
    data = pathlib.Path(path).read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise AssertionError(f"{path} is not a PNG")
    return struct.unpack(">II", data[16:24])


class ChromeWebStorePackageTests(unittest.TestCase):
    def test_upload_zip_is_reproducible_and_has_manifest_at_root(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            for out in (first, second):
                result = subprocess.run(
                    ["bash", str(ROOT / "scripts" / "package-extension.sh"), str(ROOT), "HEAD", out],
                    check=True, capture_output=True, text=True,
                )
                self.assertIn("SHA-256:", result.stdout)
            version = json.loads((ROOT / "extension" / "manifest.json").read_text(encoding="utf-8"))["version"]
            name = f"stream-to-sonos-{version}.zip"
            zip_a = pathlib.Path(first) / name
            zip_b = pathlib.Path(second) / name
            self.assertTrue(zip_a.is_file())
            self.assertEqual(zip_a.read_bytes(), zip_b.read_bytes(), "same commit must give identical bytes")
            digest = hashlib.sha256(zip_a.read_bytes()).hexdigest()
            self.assertEqual(
                (pathlib.Path(first) / "SHA256SUMS.txt").read_text(encoding="utf-8"),
                f"{digest}  {name}\n",
            )
            with zipfile.ZipFile(zip_a) as archive:
                names = archive.namelist()
                self.assertIn("manifest.json", names)
                self.assertNotIn("extension/manifest.json", names)
                self.assertFalse(any(name.startswith("/") or ".." in name.split("/") for name in names))
                self.assertFalse(any(name.endswith((".pem", ".crx", ".pyc")) or "__pycache__" in name for name in names))
                manifest = json.loads(archive.read("manifest.json"))
                self.assertEqual(manifest["manifest_version"], 3)
                self.assertEqual(manifest["version"], version)
                for required in ("popup.html", "popup.js", "worker.js", "offscreen.js", "media.js", "i18n.js", "icons/128.png"):
                    self.assertIn(required, names)
                self.assertTrue(all(not info.is_dir() for info in archive.infolist()))
                # Every entry has a fixed, commit-derived timestamp and regular file mode.
                self.assertEqual(len({info.date_time for info in archive.infolist()}), 1)
                self.assertTrue(all((info.external_attr >> 16) & 0o777 == 0o644 for info in archive.infolist()))

    def test_store_assets_have_required_dimensions(self):
        self.assertEqual(png_size(ASSETS / "icon-128.png"), (128, 128))
        screenshots = sorted((ASSETS / "screenshots").glob("*.png"))
        self.assertGreaterEqual(len(screenshots), 1)
        self.assertLessEqual(len(screenshots), 5)
        for screenshot in screenshots:
            self.assertEqual(png_size(screenshot), (1280, 800), screenshot.name)
        if (ASSETS / "promo-440x280.png").exists():
            self.assertEqual(png_size(ASSETS / "promo-440x280.png"), (440, 280))
        # The supplied store icon matches the icon in the upload package.
        self.assertEqual((ASSETS / "icon-128.png").read_bytes(), (ROOT / "extension" / "icons" / "128.png").read_bytes())

    def test_listing_and_audit_cover_required_answers(self):
        listing = (ROOT / "chrome-web-store" / "listing.md").read_text(encoding="utf-8")
        audit = (ROOT / "chrome-web-store" / "audit.md").read_text(encoding="utf-8")
        readme = (ROOT / "chrome-web-store" / "README.md").read_text(encoding="utf-8")
        for permission in ("activeTab", "scripting", "tabCapture", "offscreen", "nativeMessaging", "storage", "http://127.0.0.1/*"):
            self.assertIn(permission, listing, f"listing justifies {permission}")
        for phrase in (
            "https://stream-to-sonos.graceliu.uk/privacy",
            "Chrome Web Store User Data Policy",
            "Limited Use requirements",
            "Website content",
            "Single purpose description",
            "Test instructions",
            "Remote code",
            "dpdoiohoioboehbhnnkoogibhgiikigd",
            "bash scripts/install-mac.sh --store",
            "--store-extension-id",
            "helper-only mode",
            "https://stream-to-sonos.graceliu.uk/download#store",
            "https://stream-to-sonos.graceliu.uk/download#support",
        ):
            self.assertIn(phrase, listing, phrase)
        self.assertNotIn('Ignore the "Load unpacked"', listing)
        for phrase in (
            "Minimum Functionality",
            "local companion",
            "nativeMessaging",
            "remote code",
            "https://developer.chrome.com/docs/webstore/program-policies/policies",
            "https://developer.chrome.com/docs/webstore/images",
            "2-Step Verification",
            "--store",
            "--store-extension-id",
            "origins",
            "homepage_url",
            "/download#store",
        ):
            self.assertIn(phrase, audit, phrase)
        installer = (ROOT / "scripts" / "install-mac.sh").read_text(encoding="utf-8")
        for phrase in ("--store", "--helper-only", "--unpacked", "--store-extension-id", "allowed_origins"):
            self.assertIn(phrase, installer, phrase)
        for step in (
            "Developer Dashboard",
            "Add new item",
            "Store listing tab",
            "Privacy practices tab",
            "Distribution tab",
            "Test instructions tab",
            "Submit for review",
            "--store",
            "--store-extension-id",
            "View public key",
            "https://stream-to-sonos.graceliu.uk/download#support",
            "https://stream-to-sonos.graceliu.uk/",
        ):
            self.assertIn(step, readme, step)


if __name__ == "__main__":
    unittest.main()
