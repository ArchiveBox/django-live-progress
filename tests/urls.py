"""Export Django's installed translation catalogs as downloadable language packs."""

from gettext import GNUTranslations
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from django.contrib import admin
from django.core.cache import cache
from django.http import FileResponse, HttpResponse
from django.shortcuts import redirect, render
from django.urls import path, reverse
from django.utils import timezone
from django.utils.translation import get_language_info

from django_live_progress.views import progress_response

languages = ["es", "fr", "de"]


def export(code):
    folder = Path(admin.__file__).parent / "locale" / code / "LC_MESSAGES"
    steps = []
    files = sorted(folder.glob("*.mo"))
    for file in files:
        with file.open("rb") as catalog:
            GNUTranslations(catalog)
    steps.append({"label": "Check translations", "status": "succeeded"})
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as package:
        for file in files:
            package.write(file, file.name)
    steps.append({"label": "Compress files", "status": "succeeded"})
    with ZipFile(output) as package:
        if package.testzip() is not None:
            raise ValueError("Invalid ZIP")
    cache.set(code, output.getvalue())
    steps.append({"label": "Download ZIP", "status": "succeeded", "output_url": reverse("download", args=[code])})
    return {"id": code, "label": get_language_info(code)["name"], "status": "succeeded", "progress": 100, "steps": steps}


def exports(request):
    tasks = cache.get("exports", [])
    pending = next((task for task in tasks if task["status"] == "queued"), None)
    if request.method == "POST":
        if pending:
            pending.update(export(pending["id"]))
        else:
            tasks = [{"id": code, "label": get_language_info(code)["name"], "status": "queued"} for code in languages]
        cache.set("exports", tasks)
        return redirect("exports")
    return render(request, "exports.html", {"pending": pending and pending["label"], "review": "review" in request.GET})


def download(request, code):
    return FileResponse(BytesIO(cache.get(code)), as_attachment=True, filename=f"{code}.zip")


def progress(request):
    tasks = cache.get("exports", [])
    queued = sum(task["status"] == "queued" for task in tasks)

    def summary(*, background):
        return {"server_time": timezone.now().isoformat(), "tasks_active": 0, "tasks_queued": queued}

    def detail():
        done = len(tasks) - queued
        jobs = (
            [
                {
                    "id": "admin",
                    "label": "Django admin translations",
                    "status": "queued" if queued else "succeeded",
                    "total_tasks": len(tasks),
                    "completed_tasks": done,
                    "progress": 100 * done / len(tasks),
                    "active_tasks": tasks,
                }
            ]
            if tasks
            else []
        )
        return {**summary(background=False), "active_jobs": jobs}

    return progress_response(request, detail, summary=summary)


def review(request):
    def detail():
        return {
            "tasks_active": 0,
            "tasks_queued": 0,
            "active_jobs": [],
            "screencasts": [
                {
                    "id": "translations",
                    "job_id": "admin",
                    "title": "Language packs",
                    "url": request.build_absolute_uri(reverse("exports")),
                    "preview_url": reverse("preview"),
                    "screencast_link": reverse("exports"),
                }
            ],
        }

    return progress_response(request, detail)


def preview(request):
    return HttpResponse(cache.get("preview"), content_type="image/jpeg")


urlpatterns = [
    path("review.json", review, name="review"),
    path("review.jpg", preview, name="preview"),
    path("", exports, name="exports"),
    path("language-packs/progress.json", progress, name="progress"),
    path("download/<str:code>/", download, name="download"),
]
