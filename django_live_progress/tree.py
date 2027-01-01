"""Bounded queries for the jobs, tasks and steps shown by a progress panel."""

from collections import Counter
from collections.abc import Callable, Iterable, Sequence, Set
from datetime import datetime
from typing import Any, NamedTuple, Protocol, TypedDict, cast

from django.core.cache import cache
from django.db.models import CharField, Count, Model, Q, QuerySet
from django.db.models.functions import Cast

type Row = dict[str, Any]


class Hidden(TypedDict):
    """Describe a collapsed group of jobs by status, count and a URL to show the group."""

    status: str
    count: int
    url: str


class JobWindow(NamedTuple):
    """The rows, queued jobs and links to hidden groups selected by `job_window()`."""

    rows: list[Row]
    queued: list[Row]
    hidden: list[Hidden]


def job_window(
    jobs: QuerySet,
    sections: Iterable[tuple[str, QuerySet, int | None]],
    *,
    fields: Sequence[str],
    header_fields: Sequence[str],
    expanded: str | None = None,
    limit: int = 3,
    queue_fields: Sequence[str] = (),
    queue_limit: int = 10,
    hidden_url: Callable[[str], str] | None = None,
    count_key: str | None = None,
    refresh_total: bool = False,
) -> JobWindow:
    """Pass authorized querysets in display order. Include id and status in both field sets.

    Omit expanded for full rows, pass an empty string for headers or a job ID to load its details.
    Supply queue_fields to show both ends of the queue. Scope count_key to the viewer.
    """
    visible: list[Row] = []
    queued: list[Row] = []
    hidden: list[Hidden] = []
    for status, scope, total in sections:
        slots = max(0, limit - len(visible))
        if expanded is not None and status == "started":
            # Heartbeats change modified_at. Keep running jobs stationary under the pointer.
            visible.extend(scope.values(*header_fields).order_by("id"))
            continue
        columns = header_fields if expanded is not None else fields
        if status == "queued" and expanded is not None and queue_fields:
            # Select IDs before fetching large fields or checking history. The
            # extra ID tells us when a cached count has fallen behind the queue.
            ids = scope.order_by("-created_at", "-id").values_list("id", flat=True)
            window = list(ids[: queue_limit + 1])
            if len(window) > queue_limit:
                newest = window[: (queue_limit + 1) // 2]
                oldest = list(ids.reverse().exclude(id__in=newest)[: queue_limit // 2])
                window = newest + oldest[::-1]
                if refresh_total:
                    total = scope.count()
            else:
                total = len(window)
            by_id = {row["id"]: row for row in scope.filter(pk__in=window).values(*columns, *queue_fields)}
            ordered = [by_id[pk] for pk in window if pk in by_id]
            rows = ordered[:slots]
            queued = ordered[slots:]
            # Expanding a queued job must not move or consume another card.
            visible.extend(row.copy() for row in queued if str(row["id"]) == expanded)
        else:
            rows = list(scope.values(*columns).order_by("-modified_at")[:slots]) if slots else []
        visible.extend(rows)
        if len(rows) == slots and hidden_url:
            if total is None:
                total = cache.get_or_set(f"{count_key}:{status}", scope.count, timeout=10) if count_key else scope.count()
            more = total - len(rows) - (len(queued) if status == "queued" else 0)
            if more > 0:
                hidden.append({"status": status, "count": more, "url": hidden_url(status)})
    if expanded and visible:
        if not any(str(row["id"]) == expanded for row in visible):
            running = sum(row["status"] == "started" for row in visible)
            expanded = str(visible[0]["id"]) if running <= 1 else ""
        if expanded:
            details = jobs.filter(pk=expanded).values(*fields).first()
            if details:
                next(row for row in visible if str(row["id"]) == expanded).update(details)
    return JobWindow(visible, queued, hidden)


class DisplayedTasks(NamedTuple):
    """Look up the visible tasks by ID or job and use `detail_ids` to fetch details for tasks that have left the queue."""

    by_id: dict[str, Row]
    by_job: dict[str, list[Row]]
    ids: list[str]
    detail_ids: list[str]


class TaskWindow:
    """Reserve one shared task budget across jobs, starting with running tasks.

    Read queued rows before looking up workers. Pass their active task IDs to
    display() so live work takes priority when only some tasks fit.
    """

    def __init__(
        self,
        tasks: QuerySet,
        *,
        job_ids: Sequence[str],
        detailed_ids: Sequence[str],
        queued_fields: Sequence[str],
        hidden_url: Callable[[str, str], str],
        job_field: str = "job_id",
        limit: int = 20,
        expanded: str = "",
        format_id: Callable[[str], str] = str,
    ):
        self.job_field = job_field
        self.format_id = format_id
        self.counts: dict[str, dict[str, int]] = {key: {} for key in job_ids}
        self.hidden: dict[str, list[Hidden]] = {key: [] for key in job_ids}
        self.queued: list[Row] = []
        self._started: list[tuple[QuerySet, int, int]] = []
        if not job_ids:
            return
        scope = tasks.filter(**{f"{job_field}__in": job_ids})
        # Group on indexed keys only. Loading every historical task here
        # would make a one-second poll compete with the workers.
        for row in scope.order_by().values(job_field, "status").annotate(count=Count("*")):
            self.counts[str(row[job_field])][row["status"]] = row["count"]
        remaining = limit
        for status in ("started", "queued"):
            for key in detailed_ids:
                total = self.counts[key].get(status, 0)
                # Only the explicitly opened group gets another window.
                size = min(total, remaining + (limit if expanded == f"{key}:{status}" else 0))
                remaining = max(0, remaining - size)
                if total > size:
                    self.hidden[key].append({"status": status, "count": total - size, "url": hidden_url(key, status)})
                if not size:
                    continue
                rows = scope.filter(status=status, **{job_field: key})
                if status == "started":
                    self._started.append((rows, size, total))
                else:
                    self.queued.extend(self._rows(rows.order_by("modified_at"), queued_fields, size))

    def _rows(self, rows: QuerySet, fields: Sequence[str], size: int) -> list[Row]:
        # Project IDs as strings before display sorting so integer and UUID
        # primary keys use the same representation as the browser.
        query = rows.annotate(id_str=Cast("id", CharField()), job_id_str=Cast(self.job_field, CharField()))
        selected = sorted(query.values("id_str", "job_id_str", "status", *fields)[:size], key=lambda row: row["id_str"])
        for row in selected:
            row["id"] = self.format_id(row.pop("id_str"))
            row[self.job_field] = self.format_id(row.pop("job_id_str"))
        return selected

    def display(self, fields: Sequence[str], *, active_ids: Set[str], focus: str = "", order_by: str = "id") -> DisplayedTasks:
        """Fetch visible task fields. id, job_field and status are always included."""
        selected: list[Row] = []
        for rows, limit, total in self._started:
            if total > limit and active_ids:
                # Rank only overflowing windows. A focused task can be
                # outside the first page but must fit the same query budget.
                rows = rows.alias(live=Q(pk__in=active_ids)).order_by("-live", "id")
                if focus:
                    rows = rows.alias(focused=Q(pk=focus)).order_by("-focused", "-live", "id")
            else:
                rows = rows.order_by(order_by)
            selected.extend(self._rows(rows, fields, limit))
        selected.extend(self.queued)
        by_id = {row["id"]: row for row in selected}
        by_job: dict[str, list[Row]] = {key: [] for key in self.counts}
        # Stable ID order within each group keeps heartbeats from shuffling
        # the page. Place active work before parked siblings.
        selected.sort(key=lambda row: row["id"] not in active_ids)
        for row in selected:
            by_job[row[self.job_field]].append(row)
        ids = [row["id"] for group in by_job.values() for row in group]
        detail_ids = [row["id"] for row in selected if row["status"] != "queued"]
        return DisplayedTasks(by_id, by_job, ids, detail_ids)


class StepProgress:
    """Track timing and completion across the steps in one job or task. Supply `expected` to include
    steps that have yet to report. `pending` counts those steps and queued items. `completed` counts successes,
    while `failed` counts failures. Each final status contributes 100 percent to the overall `progress`.
    """

    def __init__(self, items: Iterable[Row] = (), *, expected: int = 0, final: Sequence[str] = ("succeeded", "failed", "skipped")):
        self.items: list[Row] = []
        self._final = final
        self._expected = expected
        self._counts: Counter[str] = Counter()
        self._progress = 0
        for item in items:
            self.add(item)

    def add(
        self,
        item: Row,
        *,
        started_at: datetime | None = None,
        ended_at: datetime | None = None,
        timeout: float | None = None,
        now: datetime | None = None,
    ) -> None:
        """Add a row with a `status` key. For a running step pass `now`, `started_at` and a `timeout` in
        seconds to estimate progress. A running step stays below 100 percent until a final status arrives.
        """
        status = item["status"]
        if status == "started":
            value = 1
            # Processes without a timeout get a running timer only. A
            # timed step must wait for completion before reaching 100%.
            if now is not None:
                if started_at and timeout:
                    elapsed = max(0.0, (now - started_at).total_seconds())
                    value = int(min(99, max(1, (elapsed / float(timeout)) * 100)))
                item.update(progress=value, timeout=timeout)
        else:
            value = 100 if status in self._final else 0
        _timing(item, started_at, ended_at)
        self.items.append(item)
        self._counts[status] += 1
        self._progress += value

    @property
    def total(self) -> int:
        return max(self._expected, len(self.items))

    @property
    def completed(self) -> int:
        return self._counts["succeeded"]

    @property
    def failed(self) -> int:
        return self._counts["failed"]

    @property
    def pending(self) -> int:
        return self.total - len(self.items) + self._counts["queued"]

    @property
    def progress(self) -> int:
        return int(self._progress / self.total) if self.total else 0


class ProcessSteps:
    """Keep the steps belonging to a job or task, keyed by ID and attempt."""

    def __init__(self, machine_id: object):
        self.machine_id = machine_id
        self._records: dict[str, list[tuple[Row, datetime | None]]] = {}

    def add(self, key: str, process: Row, *, running: bool, status: str, ended_at: datetime | None, **details: object) -> None:
        """Record the process under a job or task key. The display includes a PID only for a started
        process on the local machine.
        """
        item: Row = {
            "id": str(process["id"]),
            **details,
            "status": status,
            "source": "process",
            "process_id": str(process["id"]),
        }
        # A remote PID may identify an unrelated process on this machine.
        if status == "started" and process["pid"] and process["machine_id"] == self.machine_id:
            item["pid"] = process["pid"]
        _timing(item, process["started_at"], ended_at)
        # The displayed end time may mark readiness while the process keeps
        # running. Match attempts against the actual process lifetime.
        started = process["started_at"] or process["modified_at"]
        timestamp = started if running else (process["ended_at"] or process["modified_at"] or started)
        self._records.setdefault(key, []).append((item, timestamp))

    def for_run(self, key: str, since: datetime | None) -> Iterable[Row]:
        """Yield rows for `key` active since the supplied timestamp. Pass `None` to include all attempts."""
        for item, timestamp in self._records.get(key, ()):
            if since is None or (timestamp is not None and timestamp >= since):
                yield item


def _timing(item: Row, started: datetime | None, ended: datetime | None) -> None:
    # Running steps grow between polls. Completed ones keep a fixed span.
    if item["status"] == "started" and started:
        item["started_at"] = started.isoformat()
    elif started and ended:
        item["elapsed"] = round(max(0.0, (ended - started).total_seconds()), 1)


class StepResult(Protocol):
    """Provide status and timestamps for `StepResults` to distinguish attempts and identify completed steps."""

    status: str
    process_id: object
    start_ts: datetime | None
    end_ts: datetime | None
    modified_at: datetime | None
    created_at: datetime | None


class StepResults[T: Model]:
    """Select the latest result per step from rows ordered oldest first.

    Successful outputs from this run remain available across retries. Only the latest result counts towards progress.
    """

    def __init__(
        self,
        rows: Iterable[T],
        *,
        key: Callable[[T], tuple[str, str | None]],
        since: datetime | None,
        attempt_started_at: datetime | None,
        active: Sequence[str],
        final: Sequence[str],
    ):
        self.current: list[T] = []
        self.latest: dict[tuple[str, str | None], T] = {}
        self.successful: list[T] = []
        self.process_ids: set[str] = set()
        # Django declares field descriptors on the model class. Read their
        # values on the instance and keep the concrete model for callers.
        for result in rows:
            row = cast(StepResult, result)
            if since is not None and row.status not in active:
                updated = row.end_ts or row.start_ts or row.modified_at or row.created_at
                if updated is None or updated < since:
                    continue
            # An incomplete step older than every live worker was left over
            # when the previous attempt was interrupted.
            if (
                attempt_started_at is not None
                and row.status not in final
                and row.start_ts is not None
                and row.start_ts < attempt_started_at
            ):
                continue
            self.current.append(result)
            self.latest[key(result)] = result
            if row.status == "succeeded":
                self.successful.append(result)
            if row.process_id:
                self.process_ids.add(str(row.process_id))

    def ordered(self, statuses: Sequence[str] = ("started", "queued", "succeeded", "failed")) -> Iterable[T]:
        """Yield the latest result for each key in status priority order, then by key."""
        positions = {status: i for i, status in enumerate(statuses)}

        def order(key: tuple[str, str | None]) -> tuple[int, str, str]:
            return positions.get(cast(StepResult, self.latest[key]).status, len(positions)), key[0], key[1] or ""

        return (self.latest[key] for key in sorted(self.latest, key=order))
