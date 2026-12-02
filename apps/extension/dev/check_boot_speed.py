"""How long Wilo's start screen takes after an update when some tabs are frozen.

Usage (from the repository root, after `uv run apps/extension/setup.py`):
    uv run apps/extension/dev/check_boot_speed.py [--frozen 5]

When the extension starts after an update or reload, it asks every tab it
was tracking whether it still shows the same page. A tab that doesn't answer
(frozen, busy) costs up to 2 s, and everything else waits until that check is
done, including the start screen of a newly opened site.

What it does:
1. Opens N Instagram tabs and waits for Wilo's start screen in each, so Wilo
   tracks them.
2. Freezes them (an endless loop in each page), so they can't answer.
3. Reloads the extension like the reload button on chrome://extensions.
4. Opens YouTube and measures how long until Wilo's start screen shows.

Run it on the old and the new code and compare the times. No model is needed.
"""

import argparse
import shutil
import sys
import tempfile
import time

from check_extension import EXTENSION, Chrome, wait_for

# Wilo's first screen: the onboarding offer the first time, the start form after.
VISIBLE = ("[...document.querySelectorAll('[data-wilo-overlay]')]"
           ".filter(e => e.style.display === 'block' && e.shadowRoot && (e.shadowRoot.getElementById('intent') || e.shadowRoot.getElementById('sure'))).length")


def shown(chrome, page):
    """Whether Wilo's start screen shows; no while the page is still loading."""
    try:
        return chrome.evaluate(page, VISIBLE, timeout=10)
    except (RuntimeError, TimeoutError):
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--frozen", type=int, default=5, help="how many frozen Instagram tabs")
    args = parser.parse_args()

    profile = tempfile.mkdtemp(prefix="wilo-chrome-")
    chrome = Chrome(profile)
    ok = False
    try:
        chrome.call("Target.setDiscoverTargets", {"discover": True})
        ext_id = chrome.call("Extensions.loadUnpacked", {"path": str(EXTENSION)})["id"]
        settings = chrome.attach(chrome.call("Target.createTarget", {"url": "chrome://extensions"})["targetId"])
        time.sleep(2)
        chrome.evaluate(settings, "chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}).then(() => true)")

        # 1. Tabs that Wilo tracks.
        tabs = [chrome.attach(chrome.call("Target.createTarget", {"url": "https://www.instagram.com/"})["targetId"])
                for _ in range(args.frozen)]
        for i, tab in enumerate(tabs, 1):
            wait_for(lambda: shown(chrome, tab), 60, every=0.5, what=f"start screen in Instagram tab {i}")
        time.sleep(3)  # let Wilo save which tabs are open
        print(f"{args.frozen} Instagram tabs open, Wilo's start screen shown in each")

        # 2. Freeze them. The loop starts after this call returns, so we don't wait on a frozen page.
        for tab in tabs:
            chrome.call("Runtime.evaluate", {"expression": "setTimeout(() => { for (;;) {} }, 0); true", "returnByValue": True}, tab)
        time.sleep(2)
        print("Instagram tabs frozen")

        # 3 and 4. Reload Wilo, open another site, time the start screen.
        chrome.evaluate(settings, f"chrome.developerPrivate.reload({ext_id!r}, {{failQuietly: true}}).then(() => true)")
        t0 = time.time()
        page = chrome.attach(chrome.call("Target.createTarget", {"url": "https://www.youtube.com/"})["targetId"])
        wait_for(lambda: shown(chrome, page), 120, every=0.25, what="start screen on YouTube")
        seconds = time.time() - t0
        print(f"\nStart screen on YouTube {seconds:.1f} s after the reload, with {args.frozen} frozen tabs")
        ok = True
    finally:
        chrome.close()
        shutil.rmtree(profile, ignore_errors=True)
    print("PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
