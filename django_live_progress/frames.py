"""On-demand live frames for workers with node-local temporary storage."""

import base64
import hashlib
import logging
import time
from collections import deque
from contextlib import closing
from uuid import uuid4

from cryptography.fernet import Fernet, InvalidToken
from django.conf import settings
from django.db import connection


def _cipher(salt):
    # PostgreSQL notifications can be observed by other database clients.
    # Both ends already share the Django secret. Keep private captures
    # authenticated and encrypted even in transit between trusted nodes.
    key = hashlib.sha256(f"{salt}:{settings.SECRET_KEY}".encode()).digest()
    return Fernet(base64.urlsafe_b64encode(key))


async def serve_frames(job_id, read_frame, *, prefix="progress", salt="progress.screencast"):
    """Run this coroutine on the worker for the lifetime of one job.

    When a viewer requests a preview, PostgreSQL forwards the request to this worker.
    Supply an async `read_frame(task_id, source)` function that returns the image bytes.
    Both arguments arrive as strings. The maximum image size is 512 KiB.
    """

    import psycopg
    from psycopg import sql

    params = connection.settings_dict
    cipher = _cipher(salt)
    try:
        async with await psycopg.AsyncConnection.connect(
            dbname=params["NAME"],
            user=params["USER"] or None,
            password=params["PASSWORD"] or None,
            host=params["HOST"] or None,
            port=params["PORT"] or None,
            autocommit=True,
            connect_timeout=3,
        ) as db:
            await db.execute(sql.SQL("LISTEN {}").format(sql.Identifier(f"{prefix}_frames_{job_id.hex}")))
            pending = deque()
            while True:
                # psycopg yields a whole packet even with stop_after=1. Drain
                # it before replying on the same connection or simultaneous
                # requests for sibling tabs can lose every reply but the first.
                if not pending:
                    async for event in db.notifies(stop_after=1):
                        pending.append(event)
                event = pending.popleft()
                try:
                    request = cipher.decrypt(event.payload.encode(), ttl=3)
                    nonce, task_id, source = request.decode().split(":")
                except (ValueError, InvalidToken):
                    continue
                # A running task may not have a JPEG yet. Reply immediately
                # so the viewer can try another tab without a peer timeout.
                data = b""
                try:
                    data = await read_frame(task_id, source)
                except (OSError, ValueError):
                    pass
                if len(data) > 512 * 1024:
                    data = b""
                # NOTIFY has an 8000-byte payload ceiling. A single statement
                # delivers ordered chunks together without writing table rows.
                token = cipher.encrypt(nonce.encode() + data).decode()
                await db.execute(
                    "SELECT pg_notify(%s, i::text || ':' || substr(%s, i, 7800)) FROM generate_series(1, %s, 7800) i",
                    (f"{prefix}_reply_{nonce}", token, len(token) + 1),
                )
    except psycopg.Error:
        logging.getLogger(__name__).exception("Live frame subscription disconnected")


def request_frame(job_id, task_id, source: float | str, *, prefix="progress", salt="progress.screencast"):
    """Call from an authorized preview view to fetch the current image from `serve_frames()`.

    Pass the job and task UUIDs and a source timestamp or filename. The view receives image bytes,
    or `None` if the worker has no frame ready or the request times out.
    """
    from psycopg import sql

    cipher = _cipher(salt)
    nonce = uuid4().hex
    channel = f"{prefix}_reply_{nonce}"
    request = cipher.encrypt(f"{nonce}:{task_id.hex}:{source}".encode()).decode()
    with connection.cursor() as cursor:
        cursor.execute(sql.SQL("LISTEN {}").format(sql.Identifier(channel)))
        try:
            cursor.execute("SELECT pg_notify(%s, %s)", [f"{prefix}_frames_{job_id.hex}", request])
            deadline = time.monotonic() + 0.5
            token = bytearray()
            with closing(connection.connection.notifies(timeout=0.5)) as notifications:
                for event in notifications:
                    if time.monotonic() > deadline or len(token) > 700000:
                        break
                    if event.channel != channel:
                        continue
                    offset, _, chunk = event.payload.partition(":")
                    if offset != str(len(token) + 1):
                        break
                    token.extend(chunk.encode())
                    if len(chunk) < 7800:
                        try:
                            reply = cipher.decrypt(bytes(token), ttl=3)
                        except InvalidToken:
                            break
                        if reply.startswith(nonce.encode()):
                            return reply[len(nonce) :] or None
                        break
        finally:
            if not connection.connection.closed:
                cursor.execute(sql.SQL("UNLISTEN {}").format(sql.Identifier(channel)))
    return None
