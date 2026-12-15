"""Optional browser check: python3 tests/report_smoke.py runs/example/report.html"""
import csv
import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

file = Path(sys.argv[1]).resolve()
raw = json.loads(file.with_suffix(".json").read_text())
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path="/usr/bin/chromium", headless=True)
    page = browser.new_page(viewport={"width": 1400, "height": 1050})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_content(file.read_text())
    page.set_default_timeout(6000)
    page.wait_for_selector("#groups tr", timeout=5000)
    assert page.locator("#groups tr").count() == 6
    if len(sys.argv) > 2:
        page.screenshot(path=sys.argv[2])
    page.select_option("#group", "D")
    page.click('[data-key="cost"]')
    assert page.inner_text("#chartTitle") == "累计费用"
    page.click("#audit")
    assert raw["summary"][3]["terminal"]["instance"] in page.inner_text("#detail")
    page.click("#close")
    page.select_option("#filter", "call")
    with page.expect_download() as capture:
        page.click("#download")
    with capture.value.path().open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    days = [z for z in raw["daily"]["D"] if z["modelCalls"]]
    assert rows and [r["W"] for r in rows] == [z["W"] for z in days]
    page.set_viewport_size({"width": 390, "height": 850})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.locator("#rows tr").first.click()
    assert days[-1]["date"] in page.inner_text("#modalTitle")
    assert not errors, errors
    browser.close()
print("Report OK")
