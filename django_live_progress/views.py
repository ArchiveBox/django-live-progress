"""Short-lived, permission-scoped JSON responses for a progress monitor."""

from hashlib import sha256
from threading import Lock
from time import perf_counter

from django.core.cache import cache
from django.http import HttpResponse, JsonResponse

# Django's progress caches are process-local. Concurrent tabs must share a
# cold sample too: get_or_set evaluates the expensive callback in every thread.
# Fixed lock stripes bound memory even when many different tasks are open.
_poll_locks = tuple(Lock() for _ in range(64))
# Trees can acquire a header lock while building. Separate the lock pools so
# two simultaneous views of different tasks cannot deadlock on a collision.
_header_locks = tuple(Lock() for _ in range(64))


def cached_counts(key, compute, *, background=False, timeout=15):
    """Read progress counts from Django’s cache. On a miss, call `compute()` and store its result for `timeout` seconds.

    With `background=True`, return `None` on a miss so a hidden browser tab can avoid starting a database count.
    """
    sample = cache.get(key)
    if sample is None and not background:
        with _header_locks[hash(key) % len(_header_locks)]:
            sample = cache.get_or_set(key, compute, timeout=timeout)
    return sample


def progress_response(request, detail, *, summary=None, audience=None, scope=(), cache_detail=True, started=None):
    """Return this response from the view the progress panel polls. Check access before reading any job data.

    The worker updates the database or cache as tasks finish. Supply `detail()` to read the latest job and task data,
    and optionally `summary(background=...)` for counts when the panel is collapsed or hidden. Both can return
    dictionaries.
    Set `audience` to share detailed replies for two seconds only among users with identical access.
    """
    if started is None:
        started = perf_counter()
    polling = request.GET.get("poll") == "1"
    header_key = f"progress-header:{audience}" if polling and audience is not None else None
    background = request.GET.get("background") == "1"

    def render():
        payload = detail()
        return JsonResponse(payload) if isinstance(payload, dict) else payload

    if polling and summary and (request.GET.get("tree") == "0" or background):
        response = summary(background=background)
        if isinstance(response, dict):
            response = JsonResponse(response)
    elif header_key and cache_detail:
        # Rendered links depend on the origin. Never let distinct endpoints,
        # task selections or authorized states share a response.
        parts = (header_key, request.scheme, request.get_host(), request.get_full_path(), scope)
        key = "progress-tree:" + sha256(repr(parts).encode()).hexdigest()
        with _poll_locks[hash(key) % len(_poll_locks)]:
            cached = cache.get(key)
            if cached is None:
                response = render()
                if response.status_code == 200:
                    cache.set(key, response.content, timeout=2)
            else:
                response = HttpResponse(cached, content_type="application/json")
    else:
        response = render()
    response["Server-Timing"] = f"progress;dur={(perf_counter() - started) * 1000:.1f}"
    return response
