"""### `progress_monitor.html`

Include [the panel](django_live_progress/templates/django_live_progress/progress_monitor.html) once on a page.
Set `progress_endpoint` to the URL of your Django view. The default is `/progress.json`.

Your worker writes job and task totals. The browser polls the view, redraws changed jobs and remembers
whether the user collapsed the panel. Set `progress_auto_expand=True` to start with details visible.

### `LiveProgress(configure)`

The [browser script](django_live_progress/static/django_live_progress/live.js) starts automatically.
To customize the cards, extend the panel, clear the `start` block and load your own deferred script
in `scripts`. Call `LiveProgress` once in that script. Your callback receives the panel controls
and formatting functions. Return an object with a `renderJob(job, jobTabs)` method to supply each card’s HTML.

### `browser.html`

The panel includes [the browser preview](django_live_progress/templates/django_live_progress/browser.html)
in its `browser` block. The selected task determines which preview is visible.
Override `actions` to replace the task link, or use `controls` when rendering with `agent=True`.

### `GET /progress.json`

The panel polls this URL by default. Point `progress_endpoint` at the route you register for
your [Django view](django_live_progress/views.py). Check permissions before returning job details.

- `poll=1` requests the current job tree.
- `tree=0` asks for counts when the panel is collapsed.
- `background=1` lets the summary callback use cached counts while the tab is hidden.

[Example URL patterns](tests/urls.py)
"""
