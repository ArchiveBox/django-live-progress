# django-live-progress

[![Tests](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml)
![Django 6.0+](https://img.shields.io/badge/Django-6.0%2B-0C4B33?logo=django&logoColor=white)
![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-306998?logo=python&logoColor=white)

📊 **Show people what their background jobs are doing on a Django page.** They can see how much work remains, expand individual tasks, and open the files a job produces. The panel refreshes in place, so people keep their selection while the queue changes.

![Language pack export with one completed task, a ZIP download and two queued tasks](https://raw.githubusercontent.com/ArchiveBox/django-live-progress/main/docs/images/details.png)

- **Follow a queue.** Show active and waiting tasks. Supply recent throughput to estimate how long the queue will take to clear.
- **Find a slow step.** Expand a task to see elapsed times, failures, retries and skipped steps. A completed step can link straight to a report or ZIP file.
- **Watch browser tasks.** Switch between live tab previews, refresh a frame and open the selected task.
- **Monitor worker health.** Administrators can see CPU, memory and disk usage and find machines reporting high load, low disk space or stale statistics.
- **Keep your existing queue.** A Django view returns JSON. A separate summary lets collapsed panels request counts alone, and hidden tabs poll less often.

```mermaid
flowchart LR
    Worker -->|Records completed work| Store[(Database or cache)]
    View[Django view] -->|Reads visible jobs| Store
    Panel[Progress panel] -->|Requests updates| View
    View -->|Counts or task details| Panel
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

📱 **On small screens** the same controls work with stacked task rows.

![Mobile progress panel with the Spanish translation pack expanded](https://raw.githubusercontent.com/ArchiveBox/django-live-progress/main/docs/images/mobile.png)

- [Working Django views](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/urls.py) · [Template](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/templates/exports.html) · [Browser tests](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/test_monitor.py)
- [Response caching](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py) · [CPU and memory sampling](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/metrics.py) · [PostgreSQL frame delivery](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/frames.py)
- **Related** · celery-progress [PyPI](https://pypi.org/project/celery-progress/) / [GitHub](https://github.com/czue/celery-progress) · django-rq [PyPI](https://pypi.org/project/django-rq/) / [GitHub](https://github.com/rq/django-rq)
- **Used in ArchiveBox** · [View](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/views.py) · [Template](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/templates/progressmonitor/progress_monitor.html) · [Job cards](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/templates/static/progress-monitor.js) · [Metrics](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/metrics.py)

## API Reference

[`progress_monitor.html`](#progress_monitorhtml) · [`LiveProgress(configure)`](#liveprogressconfigure) · [`browser.html`](#browserhtml) · [`GET /progress.json`](#get-progressjson) · [`serve_frames`](#serve_frames) · [`request_frame`](#request_frame) · [`progress_response`](#progress_response)

### `progress_monitor.html`

Include [the panel](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/templates/django_live_progress/progress_monitor.html) once on a page.
Set `progress_endpoint` to the URL of your Django view. The default is `/progress.json`.

Your worker writes job and task totals. The browser polls the view, redraws changed jobs and remembers
whether the user collapsed the panel.

- `progress_auto_expand=True` starts with details visible. `progress_hide_when_idle=True` hides the panel between jobs.
- `started_at` on a running step starts a timer. Send `elapsed` in seconds when it finishes and `output_url` for its download.
- For an administrator’s view, return `is_admin=True` and `metrics` with the measurements you want to display. [Process and machine metrics](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/metrics.py) include CPU and memory samples and per-machine health warnings.

### `LiveProgress(configure)`

The [browser script](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/static/django_live_progress/live.js) starts automatically.
To customize the cards, extend the panel, clear the `start` block and load your own deferred script
in `scripts`. Call `LiveProgress` once in that script. Your callback receives the panel controls
and formatting functions. Return an object with a `renderJob(job, jobTabs)` method to supply each card’s HTML.

### `browser.html`

The panel includes [the browser preview](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/templates/django_live_progress/browser.html)
in its `browser` block. Supply a [`screencasts` list](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/urls.py#L89) with a stable task `id`, `job_id`, `title`, `url`, `preview_url` and `screencast_link`. The selected task determines which preview is visible.
Override `actions` to replace the task link, or use `controls` when rendering with `agent=True`.

### `GET /progress.json`

The panel polls this URL by default. Point `progress_endpoint` at the route you register for
your [Django view](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py). Check permissions before returning job details.

- `poll=1` requests the current job tree.
- `tree=0` asks for counts when the panel is collapsed.
- `background=1` lets the summary callback use cached counts while the tab is hidden.

[Example URL patterns](https://github.com/ArchiveBox/django-live-progress/blob/main/tests/urls.py)

### `serve_frames`

[`from django_live_progress.frames import serve_frames`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/frames.py#L24)

When the web server and worker run on separate machines, the web server can request a preview from the worker through PostgreSQL. Run this coroutine on the worker for the lifetime of one job.

Supply an async `read_frame(task_id, source)` function that returns the image bytes.
Both arguments arrive as strings. The maximum image size is 512 KiB.

### `request_frame`

[`from django_live_progress.frames import request_frame`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/frames.py#L82)

Call from an authorized preview view to fetch the current image from [`serve_frames()`](#serve_frames).

Pass the job and task UUIDs and a source timestamp or filename. The view receives image bytes,
or `None` if the worker has no frame ready or the request times out.

### `progress_response`

[`from django_live_progress.views import progress_response`](https://github.com/ArchiveBox/django-live-progress/blob/main/django_live_progress/views.py#L30)

Return this response from the view the progress panel polls. Check access before reading any job data.

Your worker updates the database or cache as tasks finish. Supply `detail()` to read the latest job and task data,
and optionally `summary(background=...)` for counts when the panel is collapsed or hidden. Both can return dictionaries.
Set `audience` to share detailed replies for two seconds only among users with identical access.
