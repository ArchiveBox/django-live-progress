"""### `progress_monitor.html`

Include [the panel](django_live_progress/templates/django_live_progress/progress_monitor.html) once on a page.
Set `progress_endpoint` to the URL of the Django view. The default is `/progress.json`.

The worker writes job and task totals. The browser polls the view, redraws changed jobs and remembers
whether the user collapsed the panel.

- `progress_auto_expand=True` starts with details visible. `progress_hide_when_idle=True` hides the panel
  between jobs.
- `started_at` on a running step starts a timer. Send `elapsed` in seconds when it finishes and `output_url`
  for its download.
- For an administrator’s view, return `is_admin=True` and `metrics` with the selected measurements. [Process and machine metrics](django_live_progress/metrics.py) include CPU and memory samples and per-machine health warnings.

### `LiveProgress(configure)`

The [browser script](django_live_progress/static/django_live_progress/live.js) starts automatically.
To customize the cards, extend the panel, clear the `start` block and load a custom deferred script
in `scripts`. Call `LiveProgress` once in that script. The callback receives the panel controls
and formatting functions. Return an object with a `renderJob(job)` method to supply each card’s HTML.

### `GET /progress.json`

Use `progress_endpoint` to change the default [Django view](django_live_progress/views.py) URL. Check permissions before returning job details.

- `poll=1` requests the current job tree.
- `tree=0` asks for counts when the panel is collapsed.
- `background=1` lets the summary callback use cached counts while the tab is hidden.

[Example URL patterns](tests/urls.py)
"""
