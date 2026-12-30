"""Exercise worker-to-viewer transfers over a real PostgreSQL connection."""

import asyncio
from contextlib import suppress
from uuid import uuid4

import pytest
from django.core.cache import cache
from django.db import connection
from playwright.sync_api import expect, sync_playwright

from django_live_progress.frames import request_frame, serve_frames


@pytest.mark.django_db(transaction=True)
def test_live_frame_transfer(live_server):
    job, task = uuid4(), uuid4()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.goto(live_server.url)
        page.get_by_role("button").first.wait_for()
        frame = page.screenshot(type="jpeg")
        browser.close()
    assert len(frame) > 7800

    async def preview(task_id, source):
        assert task_id == task.hex
        assert source == "latest.jpg"
        return frame

    def receive():
        try:
            return request_frame(job, task, "latest.jpg")
        finally:
            connection.close()

    async def exchange():
        listener = asyncio.create_task(serve_frames(job, preview))
        try:
            # LISTEN takes effect on commit. Wait for the subscribed
            # connection before sending the first viewer request.
            import psycopg

            async with await psycopg.AsyncConnection.connect(dbname=connection.settings_dict["NAME"], autocommit=True) as db:
                while True:
                    row = await db.execute(
                        "SELECT 1 FROM pg_stat_activity WHERE query = %s AND state='idle'", (f'LISTEN "progress_frames_{job.hex}"',)
                    )
                    if await row.fetchone():
                        break
                    if listener.done():
                        await listener
                        raise RuntimeError("Listener exited")
            received = await asyncio.to_thread(receive)
            assert received == frame
            cache.set("preview", received)
        finally:
            listener.cancel()
            with suppress(asyncio.CancelledError):
                await listener

    asyncio.run(asyncio.wait_for(exchange(), timeout=10))
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.goto(f"{live_server.url}/?review")
        expect(page.get_by_role("tab", name="Language packs")).to_have_attribute("aria-selected", "true")
        image = page.get_by_alt_text("Saved screenshot")
        expect(image).to_be_visible()
        assert image.evaluate("img => img.naturalWidth") == 1280
        page.get_by_role("button", name="Hide preview for Language packs").click()
        expect(image).to_have_count(0)
        page.get_by_label("Open a live tab").select_option("translations")
        expect(image).to_be_visible()
        browser.close()
