"""Copies the modules Liveshard shares with Shardloom from a Shardloom checkout, so fixes and new effects there come
over unchanged. Run it, run the tests, and commit.

    python tools/sync_shardloom.py ../shardloom
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Shardloom's web/js modules used here as they are (store.js gets its own database name).
SHARED = ["analysis.js", "engine.js", "events.js", "formats.js", "fx.js", "pace.js", "pack.js", "pool.js", "prism.js", "project.js",
          "rand.js", "renderer.js", "shaders.js", "store.js", "titles.js", "trim.js", "visuals.js"]
VENDOR = ["standalone.module.js", "fflate.mjs"]
STORE_HEADER = ("// Everything kept on the device, in the browser's IndexedDB: projects, their media files, the cut shards and\n"
                "// recordings. (Shardloom's store.js, under its own name, so the two apps never share a database.)\n")


def adapt(name: str, text: str) -> str:
    if name != "store.js":
        return text
    body = text.split("\n\n", 1)[1]
    if 'const NAME = "shardloom";' not in body:
        raise SystemExit("store.js no longer names its database the way this tool expects: look at it by hand")
    return STORE_HEADER + "\n" + body.replace('const NAME = "shardloom";', 'const NAME = "liveshard";')


def main(argv: list[str]) -> int:
    src = Path(argv[1] if len(argv) > 1 else ROOT.parent / "shardloom")
    if not (src / "web" / "js" / "engine.js").exists():
        print(f"no Shardloom checkout at {src}", file=sys.stderr)
        return 1
    changed = []
    for name in SHARED:
        new = adapt(name, (src / "web" / "js" / name).read_text())
        dest = ROOT / "web" / "js" / name
        if not dest.exists() or dest.read_text() != new:
            dest.write_text(new)
            changed.append(f"js/{name}")
    for name in VENDOR:
        new = (src / "web" / "vendor" / name).read_bytes()
        dest = ROOT / "web" / "vendor" / name
        if not dest.exists() or dest.read_bytes() != new:
            dest.write_bytes(new)
            changed.append(f"vendor/{name}")
    print("updated: " + ", ".join(changed) if changed else "already the same as Shardloom's")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
