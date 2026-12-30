"""Serve the latest sample while one worker refreshes it off the request path."""

import logging
from contextvars import copy_context
from threading import Lock, Thread

from django.core.cache import cache
from django.db import close_old_connections, connections

_refresh_lock = Lock()


def refresh_in_background(
    key, refresh, *, lock=_refresh_lock, backend=cache, timeout=60, context=copy_context, name="progress", optional=False
):
    # Avoid competing scans within this process and throttle across workers
    # sharing the same cache. Errors must never retain the statistics slot.
    if not lock.acquire(blocking=False):
        return
    try:
        due = backend.add(f"{key}:refresh", True, timeout=timeout)
    except Exception:
        lock.release()
        if not optional:
            raise
        return
    if not due:
        lock.release()
        return

    def run():
        try:
            close_old_connections()
            refresh()
        except Exception:
            logging.getLogger(__name__).exception("Could not refresh %s", name)
        finally:
            connections.close_all()
            lock.release()

    try:
        # Keep the scheduling request's trace and user context. Each thread
        # still owns its Django database connections.
        Thread(target=context().run, args=(run,), name=name, daemon=True).start()
    except RuntimeError:
        lock.release()
        logging.getLogger(__name__).exception("Could not start %s refresh", name)
