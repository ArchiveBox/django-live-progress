import asyncio
import subprocess
from functools import partial
from pathlib import Path
from threading import Event
from urllib.parse import urlencode

import psutil
from django.core.cache import cache
from django.test import RequestFactory

from django_live_progress.cache import refresh_in_background
from django_live_progress.metrics import sample_usage
from django_live_progress.views import cached_counts, progress_response


def test_monitor_poll_shares_tree_and_keeps_background_queries_cheap():
    def read(audience, **query):
        request = RequestFactory().get("/jobs/?" + urlencode(query))
        response = progress_response(
            request,
            lambda: {"jobs": cache.get("queue")},
            audience=audience,
            summary=lambda background: {"total": cached_counts("count", partial(cache.get, "total"), background=background)},
        )
        assert response.status_code == 200
        assert response["Server-Timing"].startswith("progress;dur=")
        return response.content

    cache.set("queue", ["es"])
    cache.set("total", 1)
    assert read("staff", poll=1, background=1) == b'{"total": null}'
    assert read("staff", poll=1, tree=0) == b'{"total": 1}'
    first = read("staff", poll=1)
    cache.set("queue", ["fr"])
    cache.set("total", 2)
    assert read("staff", poll=1) == first
    assert read("staff", poll=1, background=1) == b'{"total": 1}'
    assert read("staff", poll=1, expanded_job="translations") != first
    assert read("staff", poll=0) != first
    assert read("editors", poll=1) != first


def test_background_refresh_keeps_request_context():
    from contextvars import ContextVar

    key = ContextVar("key")
    key.set("language-packs")
    ready = Event()

    def update():
        cache.set(key.get(), sorted(path.name for path in Path(__file__).parent.glob("*.py")))
        ready.set()

    refresh_in_background(key.get(), update)
    assert ready.wait(timeout=5)
    assert "urls.py" in cache.get(key.get())


def test_subprocess_usage():
    async def measure():
        with subprocess.Popen(["cat"], stdin=subprocess.PIPE) as process:
            try:
                usage = sample_usage({process.pid: process}, psutil.cpu_count)
                sample = await anext(usage)
                assert sample["ram_bytes"] > 0
                assert sample["cpu_percent"] >= 0
                await usage.aclose()
            finally:
                process.communicate(b"")

    asyncio.run(measure())
