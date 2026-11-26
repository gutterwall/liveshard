"""Draws the PNG icons from web/icons/icon.svg with Chrome (through Playwright)."""

from pathlib import Path

from playwright.sync_api import sync_playwright

ICONS = Path(__file__).resolve().parents[1] / "web" / "icons"


def main():
    svg = (ICONS / "icon.svg").read_text()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome")
        for name, size, pad in [("icon-180.png", 180, 0), ("icon-192.png", 192, 0), ("icon-512.png", 512, 0),
                                ("icon-maskable-512.png", 512, 0.1)]:
            page = browser.new_page(viewport={"width": size, "height": size})
            inner = round(size * (1 - 2 * pad))
            page.set_content(f"""<body style="margin:0;background:{'#121216' if pad else 'transparent'};display:grid;
                place-items:center;width:{size}px;height:{size}px">
                <div style="width:{inner}px;height:{inner}px">{svg.replace('<svg ', '<svg width="100%" height="100%" ')}</div></body>""")
            page.screenshot(path=str(ICONS / name), omit_background=not pad)
            page.close()
        browser.close()


if __name__ == "__main__":
    main()
