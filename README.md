# django-live-progress

[![Tests](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml)
![Django 6.0+](https://img.shields.io/badge/Django-6.0%2B-0C4B33?logo=django&logoColor=white)
![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-306998?logo=python&logoColor=white)

📊 **Track background jobs and open their results from a live dashboard in Django.**

![Language pack export with one completed task, a ZIP download and two queued tasks](https://raw.githubusercontent.com/ArchiveBox/django-live-progress/main/docs/images/details.png)

- See queue counts and estimated time remaining.
- Expand a task to check elapsed time, failures, retries and skipped steps.
- Download completed files as they become available.
- Monitor CPU, memory and disk usage across machines.

```mermaid
flowchart LR
    A[Queued jobs] --> B[Running tasks]
    B --> C[Completed steps and downloads]
    B --> D[Failures and retries]
```

1. **Install**

   ```sh
   uv add git+https://github.com/ArchiveBox/django-live-progress.git
   ```

2. **`settings.py`**

   ```python
   INSTALLED_APPS += ["django_live_progress"]  # Alongside django.contrib.staticfiles
   STATIC_URL = "/static/"
   ```

3. **`urls.py`** · Read the signed-in user's jobs from [Django's cache](https://docs.djangoproject.com/en/6.0/topics/cache/). Use a shared cache when the worker and web app run in separate processes.

   ```python
   from django.contrib.auth.decorators import login_required
   from django.core.cache import cache
   from django.urls import path
   from django_live_progress.views import progress_response


   @login_required
   def progress(request):
       key = f"jobs:{request.user.pk}"
       empty = {"tasks_active": 0, "tasks_queued": 0, "active_jobs": []}
       return progress_response(request, lambda: cache.get(key, empty))


   urlpatterns += [path("jobs/progress.json", progress, name="progress")]
   ```

4. **Worker** · Publish the latest counts and task details after each change.

   ```python
   from django.core.cache import cache

   steps = [
       {"label": "Calculate totals", "status": "succeeded", "elapsed": 2.4},
       {"label": "Generate PDF", "status": "started"},
   ]
   task = {"id": "july", "label": "July statement", "status": "started", "progress": 50, "steps": steps}
   job = {
       "id": "statements",
       "label": "Monthly statements",
       "status": "started",
       "completed_tasks": 7,
       "total_tasks": 10,
       "progress": 70,
       "active_tasks": [task],
   }
   cache.set(f"jobs:{user_id}", {"tasks_active": 1, "tasks_queued": 2, "active_jobs": [job]}, timeout=3600)
   ```

5. **Page template**

   ```django
   {% url "progress" as endpoint %}
   {% include "django_live_progress/progress_monitor.html" with progress_endpoint=endpoint progress_auto_expand=True %}
   ```

![Collapsed export with queue counts and a progress bar](https://raw.githubusercontent.com/ArchiveBox/django-live-progress/main/docs/images/summary.png)

![Mobile progress panel with the Spanish translation pack expanded](https://raw.githubusercontent.com/ArchiveBox/django-live-progress/main/docs/images/mobile.png)

- [Working Django views](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/urls.py) · [Template](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/templates/exports.html) · [Browser tests](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/test_monitor.py)
- [Response caching](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py) · [CPU and memory sampling](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/metrics.py)
- **Related** · celery-progress [PyPI](https://pypi.org/project/celery-progress/) / [GitHub](https://github.com/czue/celery-progress) · django-rq [PyPI](https://pypi.org/project/django-rq/) / [GitHub](https://github.com/rq/django-rq)
- **Used in ArchiveBox** · [View](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/views.py) · [Template](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/templates/progressmonitor/progress_monitor.html) · [Job cards](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/templates/static/progress-monitor.js) · [Metrics](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/metrics.py)

## API Reference

[`progress_monitor.html`](#progress_monitorhtml) · [`LiveProgress(configure)`](#liveprogressconfigure) · [`GET /progress.json`](#get-progressjson) · [`job_window`](#job_window) · [`TaskWindow`](#taskwindow) · [`StepProgress`](#stepprogress) · [`ProcessSteps`](#processsteps) · [`StepResults`](#stepresults) · [`cached_counts`](#cached_counts) · [`progress_response`](#progress_response)

### `progress_monitor.html`

Include [the panel](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/templates/django_live_progress/progress_monitor.html) once on a page.
Set `progress_endpoint` to the URL of the Django view. The default is `/progress.json`.

The worker writes job and task totals. The browser polls the view, redraws changed jobs and remembers
whether the user collapsed the panel.

- `progress_auto_expand=True` starts with details visible. `progress_hide_when_idle=True` hides the panel
  between jobs.
- `started_at` on a running step starts a timer. Send `elapsed` in seconds when it finishes and `output_url`
  for its download.
- For an administrator’s view, return `is_admin=True` and `metrics` with the selected measurements. [Process and machine metrics](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/metrics.py) include CPU and memory samples and per-machine health warnings.

### `LiveProgress(configure)`

The [browser script](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/static/django_live_progress/live.js) starts automatically.
To customize the cards, extend the panel, clear the `start` block and load a custom deferred script
in `scripts`. Call `LiveProgress` once in that script. The callback receives the panel controls
and formatting functions. Return an object with a `renderJob(job)` method to supply each card’s HTML.

### `GET /progress.json`

Use `progress_endpoint` to change the default [Django view](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py) URL. Check permissions before returning job details.

- `poll=1` requests the current job tree.
- `tree=0` asks for counts when the panel is collapsed.
- `background=1` lets the summary callback use cached counts while the tab is hidden.

[Example URL patterns](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/urls.py)

### `job_window`

[`from django_live_progress.tree import job_window`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/tree.py#L27)

```text
def job_window(
    jobs: QuerySet, sections: Iterable[tuple[str, QuerySet, int | None]], *,
    fields: Sequence[str], header_fields: Sequence[str],
    expanded: str | None = None, limit: int = 3,
    queue_fields: Sequence[str] = (), queue_limit: int = 10,
    hidden_url: Callable[[str], str] | None = None,
    count_key: str | None = None, refresh_total: bool = False,
) -> JobWindow: ...
```

Pass authorized querysets in display order. Include id and status in both field sets.

Omit expanded for full rows, pass an empty string for headers or a job ID to load its details.
Supply queue_fields to show both ends of the queue. Scope count_key to the viewer.

### `TaskWindow`

[`from django_live_progress.tree import TaskWindow`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/tree.py#L102)

```text
class TaskWindow:
    def __init__(
        self, tasks: QuerySet, *, job_ids: Sequence[str],
        detailed_ids: Sequence[str], queued_fields: Sequence[str],
        hidden_url: Callable[[str, str], str], job_field: str = 'job_id',
        limit: int = 20, expanded: str = '', format_id: Callable[[str], str] = str,
    ): ...
    def display(
        self, fields: Sequence[str], *, active_ids: Set[str], focus: str = '',
        order_by: str = 'id',
    ) -> DisplayedTasks: ...
```

Reserve one shared task budget across jobs, starting with running tasks.

Read queued rows before looking up workers. Pass their active task IDs to
display() so live work takes priority when only some tasks fit.

#### `TaskWindow.display`

Fetch visible task fields. id, job_field and status are always included.

### `StepProgress`

[`from django_live_progress.tree import StepProgress`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/tree.py#L188)

```text
class StepProgress:
    def __init__(
        self, items: Iterable[Row] = (), *, expected: int = 0,
        final: Sequence[str] = ('succeeded', 'failed', 'skipped'),
    ): ...
    def add(
        self, item: Row, *, started_at: datetime | None = None,
        ended_at: datetime | None = None, timeout: float | None = None,
        now: datetime | None = None,
    ) -> None: ...
    @property
    def total(self) -> int: ...
    @property
    def completed(self) -> int: ...
    @property
    def failed(self) -> int: ...
    @property
    def pending(self) -> int: ...
    @property
    def progress(self) -> int: ...
```

Track timing and completion across the steps in one job or task. Supply `expected` to include
steps that have yet to report. `pending` counts those steps and queued items. `completed` counts successes,
while `failed` counts failures. Each final status contributes 100 percent to the overall `progress`.

#### `StepProgress.add`

Add a row with a `status` key. For a running step pass `now`, `started_at` and a `timeout` in
seconds to estimate progress. A running step stays below 100 percent until a final status arrives.

### `ProcessSteps`

[`from django_live_progress.tree import ProcessSteps`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/tree.py#L253)

```text
class ProcessSteps:
    def __init__(self, machine_id: object): ...
    def add(
        self, key: str, process: Row, *, running: bool, status: str,
        ended_at: datetime | None, **details: object,
    ) -> None: ...
    def for_run(self, key: str, since: datetime | None) -> Iterable[Row]: ...
```

Keep the steps belonging to a job or task, keyed by ID and attempt.

#### `ProcessSteps.add`

Record the process under a job or task key. The display includes a PID only for a started
process on the local machine.

#### `ProcessSteps.for_run`

Yield rows for `key` active since the supplied timestamp. Pass `None` to include all attempts.

### `StepResults`

[`from django_live_progress.tree import StepResults`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/tree.py#L305)

```text
class StepResults[T: Model]:
    def __init__(
        self, rows: Iterable[T], *, key: Callable[[T], tuple[str, str | None]],
        since: datetime | None, attempt_started_at: datetime | None,
        active: Sequence[str], final: Sequence[str],
    ): ...
    def ordered(
        self,
        statuses: Sequence[str] = ('started', 'queued', 'succeeded', 'failed'),
    ) -> Iterable[T]: ...
```

Select the latest result per step from rows ordered oldest first.

Successful outputs from this run remain available across retries. Only the latest result counts towards progress.

#### `StepResults.ordered`

Yield the latest result for each key in status priority order, then by key.

### `cached_counts`

[`from django_live_progress.views import cached_counts`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py#L19)

```text
def cached_counts(key, compute, *, background=False, timeout=15): ...
```

Read progress counts from Django’s cache. On a miss, call `compute()` and store its result for `timeout` seconds.

With `background=True`, return `None` on a miss so a hidden browser tab can avoid starting a database count.

### `progress_response`

[`from django_live_progress.views import progress_response`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py#L31)

```text
def progress_response(
    request, detail, *, summary=None, audience=None, scope=(),
    cache_detail=True, started=None,
): ...
```

Return this response from the view the progress panel polls. Check access before reading any job data.

The worker updates the database or cache as tasks finish. Supply `detail()` to read the latest job and task data,
and optionally `summary(background=...)` for counts when the panel is collapsed or hidden. Both can return
dictionaries.
Set `audience` to share detailed replies for two seconds only among users with identical access.
