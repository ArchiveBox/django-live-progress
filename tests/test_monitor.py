import os
from pathlib import Path
from zipfile import ZipFile

import pytest
from playwright.sync_api import expect, sync_playwright


@pytest.mark.django_db(transaction=True)
def test_monitor_details_and_preferences(live_server, tmp_path: Path):
    images = Path(os.environ.get("SCREENSHOT_DIR", tmp_path))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 920, "height": 620}, has_touch=True)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(live_server.url)
        expect(page.locator("#idle-message")).to_have_text("No active jobs")
        page.get_by_role("button", name="Queue translations").click()
        expect(page.locator(".task-item")).to_have_count(3)
        expect(page.locator(".job-badge.done")).to_have_text("0/3")
        # A tablet can use both a mouse and touch on the same page.
        badge = page.locator("#metric-status")
        badge.hover()
        expect(badge).to_have_attribute("title", "Tasks: 0 active, 3 queued.")
        badge.locator("svg").click()
        expect(page.locator(".progress-content")).to_be_hidden()
        badge.tap()
        tooltip = page.get_by_role("tooltip")
        expect(tooltip).to_have_text("Tasks: 0 active, 3 queued.")
        expect(page.locator(".progress-content")).to_be_hidden()
        badge.click()
        expect(tooltip).to_be_hidden()
        expect(page.locator(".progress-content")).to_be_visible()
        page.get_by_role("button", name="Export Spanish").click()
        expect(page.locator(".job-badge.done")).to_have_text("1/3")
        page.locator(".task-toggle").first.click()
        expect(page.locator(".step-badge.succeeded")).to_have_count(3)
        page.mouse.move(0, 0)
        page.locator("body").screenshot(path=str(images / "details.png"), animations="disabled")
        with page.expect_download() as result:
            page.get_by_text("Download ZIP").click()
        with ZipFile(result.value.path()) as package:
            assert package.testzip() is None
            assert "django.mo" in package.namelist()
        page.locator(".job-toggle").click()
        expect(page.locator(".task-item")).to_have_count(0)
        page.mouse.move(0, 0)
        page.locator("body").screenshot(path=str(images / "summary.png"), animations="disabled")
        page.locator(".job-toggle").click()
        expect(page.locator(".step-badge.succeeded")).to_have_count(3)
        page.set_viewport_size({"width": 390, "height": 844})
        page.mouse.move(0, 0)
        page.locator("body").screenshot(path=str(images / "mobile.png"), animations="disabled")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        # The panel reopens in its last state. A collapsed poll requests counts only.
        page.locator("#progress-collapse").click()
        # Finish the previous document first so the response body belongs to this page.
        page.goto("about:blank")
        with page.expect_response(lambda response: "tree=0" in response.url) as poll:
            page.goto(live_server.url)
        assert "active_jobs" not in poll.value.json()
        expect(page.locator(".progress-content")).to_be_hidden()
        page.locator("#progress-collapse").click()
        expect(page.locator(".task-item")).to_have_count(3)
        # A second operator can finish the next export during a poll.
        # The already open task and its download link must retain their nodes.
        page.locator(".task-toggle").first.click()
        link = page.get_by_text("Download ZIP").element_handle()
        operator = browser.new_page()
        operator.goto(live_server.url)
        operator.get_by_role("button", name="Export French").click()
        expect(page.locator(".job-badge.done")).to_have_text("2/3")
        assert link.evaluate("el => el.isConnected")
        expect(page.locator(".step-badge.succeeded")).to_have_count(3)
        # The queue was already visible in the initial HTML. It must still
        # disappear when the last job finishes in the other operator's tab.
        operator.get_by_role("button", name="Export German").click()
        with page.expect_response(lambda response: "tree=0" in response.url) as poll:
            page.locator("#progress-collapse").click()
        assert poll.value.json()["tasks_queued"] == 0
        expect(page.locator("#progress-monitor .header-bar")).to_be_hidden()
        page.locator("body").screenshot(path=str(images / "idle.png"), animations="disabled")
        assert not errors
        browser.close()
