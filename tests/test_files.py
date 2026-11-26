"""The app's files: everything is cached for offline use, versions agree, and the shared modules are Shardloom's."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
sys.path.insert(0, str(ROOT / "tools"))

import sync_shardloom  # noqa: E402


def cached():
    text = (WEB / "sw.js").read_text()
    return set(re.findall(r'"([^"]+)"', text.split("const FILES = [", 1)[1].split("];", 1)[0]))


def test_every_file_is_cached_for_offline_use():
    files = {str(p.relative_to(WEB)) for p in WEB.rglob("*") if p.is_file() and p.name != "sw.js"}
    assert cached() - {"./"} == files


def test_versions_agree():
    app = re.search(r'export const VERSION = "([^"]+)"', (WEB / "js" / "app.js").read_text()).group(1)
    sw = re.search(r'const CACHE = "liveshard-([^"]+)"', (WEB / "sw.js").read_text()).group(1)
    assert app == sw


def test_the_manifest_and_its_icons():
    m = json.loads((WEB / "manifest.webmanifest").read_text())
    assert m["name"] == "Liveshard"
    for icon in m["icons"]:
        assert (WEB / icon["src"]).exists()


def test_the_shared_modules_are_all_here():
    for name in sync_shardloom.SHARED:
        assert (WEB / "js" / name).exists(), name
    for name in sync_shardloom.VENDOR:
        assert (WEB / "vendor" / name).exists(), name


def test_its_own_database():
    store = (WEB / "js" / "store.js").read_text()
    assert 'const NAME = "liveshard";' in store and "shardloom\";" not in store


def test_imports_resolve():
    for js in (WEB / "js").glob("*.js"):
        for target in re.findall(r'from "(\.{1,2}/[^"]+)"', js.read_text()):
            assert (js.parent / target).resolve().exists(), f"{js.name} imports {target}"
