"""Read a public Chhez channel in a disposable Chrome context. No account or saved profile."""
import json
import re
import sys
from contextlib import closing

MAX_HTML = 4_000_000
MAX_CSV = 2_000_000


def collect(channel):
    if not re.fullmatch(r"[a-fA-F0-9]{32}", channel):
        raise ValueError("invalid channel")
    from playwright.sync_api import Error, sync_playwright
    url = f"https://chhez.org/channel/chzzk/{channel}?tab=history"
    with sync_playwright() as pw:
        browser = None
        for browser_channel in ("chrome", "msedge"):
            try:
                browser = pw.chromium.launch(channel=browser_channel, chromium_sandbox=True, timeout=10000)
                break
            except Error:
                continue
        if browser is None:
            return {"status": "no_browser"}
        with closing(browser):
            page = browser.new_page(accept_downloads=True, locale="ko-KR", timezone_id="Asia/Seoul")
            page.set_default_timeout(6000)
            response = page.goto(url, wait_until="domcontentloaded", timeout=20000)
            if not response or page.url != url or response.request.redirected_from:
                return {"status": "limited" if response and response.status == 429 else "unavailable"}
            if response.status == 404:
                return {"status": "no_channel_data"}
            if response.status != 200:
                return {"status": "limited" if response.status == 429 else "unavailable"}
            if ("text/html" not in response.headers.get("content-type", "") or
                    response.headers.get("cf-mitigated") or "security checkpoint" in page.title().lower()):
                return {"status": "unavailable"}
            body = response.body()
            if not body or len(body) > MAX_HTML:
                return {"status": "unavailable"}
            result = {"status": "ok", "html": body.decode("utf-8")}
            # The channel's own CSV lists broadcasts; timestamped transitions live in the page.
            try:
                page.get_by_role("tab", name="방송기록", selected=True).wait_for()
                page.get_by_text(channel, exact=True).first.wait_for()
                with page.expect_download() as downloaded:
                    page.get_by_role("button", name="CSV 다운로드", exact=True).click()
                path = downloaded.value.path()
                if path and page.url == url and 0 < path.stat().st_size <= MAX_CSV:
                    result["csv"] = path.read_text(encoding="utf-8-sig")
            except (Error, OSError, UnicodeError):
                pass
            return result


if __name__ == "__main__":
    try:
        output = collect(sys.argv[1])
    except ImportError:
        output = {"status": "no_browser"}
    except Exception:
        output = {"status": "unavailable"}
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode("utf-8"))

