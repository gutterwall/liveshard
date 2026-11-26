"""Shared fixtures: a web server for the repository and Chrome (through Playwright) to run the app's JavaScript."""

from __future__ import annotations

import functools
import http.server
import os
import shutil
import threading
from pathlib import Path

import pytest

playwright = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="session")
def server():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def launch(pw, args=()):
    args = ["--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required", *args]
    try:
        return pw.chromium.launch(channel="chrome", args=args)
    except Exception:
        if not shutil.which("chromium"):
            if os.environ.get("LIVESHARD_REQUIRE_BROWSER"):
                raise
            pytest.skip("no Chrome for the browser tests")
        return pw.chromium.launch(executable_path=shutil.which("chromium"), args=args)


@pytest.fixture(scope="session")
def browser():
    with playwright.sync_playwright() as pw:
        b = launch(pw)
        yield b
        b.close()


@pytest.fixture(scope="module")
def page(server, browser):
    pg = browser.new_page()
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.goto(f"{server}/tests/harness.html")
    pg.wait_for_function("window.ready === true")
    yield pg
    pg.close()
    assert not errors, errors


def js(page, body: str, arg=None):
    """Runs body (an async function body with `m` holding the modules and `arg`) in the page."""
    return page.evaluate(f"async (arg) => {{ const m = window.mods; {body} }}", arg)
