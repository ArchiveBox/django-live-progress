# django-live-progress

[![Tests](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/ArchiveBox/django-live-progress/actions/workflows/tests.yml)
![Django 6.0+](https://img.shields.io/badge/Django-6.0%2B-0C4B33?logo=django&logoColor=white)
![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-306998?logo=python&logoColor=white)

📊 **Show people what their background jobs are doing on a Django page.** They can see how much work remains, expand individual tasks, and open the files a job produces. The panel refreshes in place, so people keep their selection while the queue changes.

![Language pack export with one completed task, a ZIP download and two queued tasks](docs/images/details.png)

- **Reports** · Show which monthly statements are ready to download while the rest are still rendering.
- **Data imports** · Show which files passed validation and which rows need attention.
- **Browser tests** · Follow multiple live tabs, switch previews and inspect a saved screenshot.

A normal Django view returns JSON. Keep your existing worker or task queue. The browser requests less data when the panel is collapsed and polls less often when the page is out of view.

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

   steps = [{"label": "Calculate totals", "status": "succeeded"}, {"label": "Generate PDF", "status": "started"}]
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

![Collapsed export with queue counts and a progress bar](docs/images/summary.png)

📱 **On small screens** the same controls work with stacked task rows.

![Mobile progress panel with the Spanish translation pack expanded](docs/images/mobile.png)

- [Working Django views](tests/urls.py) · [Template](tests/templates/exports.html) · [Browser tests](tests/test_monitor.py)
- [Response caching](django_live_progress/views.py) · [CPU and memory sampling](django_live_progress/metrics.py) · [PostgreSQL frame delivery](django_live_progress/frames.py)
- **Related** · celery-progress [PyPI](https://pypi.org/project/celery-progress/) / [GitHub](https://github.com/czue/celery-progress) · django-rq [PyPI](https://pypi.org/project/django-rq/) / [GitHub](https://github.com/rq/django-rq)
- **Used in ArchiveBox** · [View](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/views.py) · [Template](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/templates/progressmonitor/progress_monitor.html) · [Job cards](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/templates/static/progress-monitor.js) · [Metrics](https://github.com/ArchiveBox/ArchiveBox/blob/dev/archivebox/progressmonitor/metrics.py)

## API Reference

### `progress_response`

[`from django_live_progress.views import progress_response`](django_live_progress/views.py#L30)

Return this response from the view the progress panel polls. Check access before reading any job data.

Your worker updates the database or cache as tasks finish. Supply `detail()` to read the latest job and task data,
and optionally `summary(background=...)` for counts when the panel is collapsed or hidden. Both can return dictionaries.
Set `audience` to share detailed replies for two seconds only among users with identical access.

```python
progress_response(
    request, detail, *, summary=None, audience=None, scope=(),
    cache_detail=True, started=None,
)
```
