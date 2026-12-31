from datetime import timedelta

import pytest
from django.conf import global_settings
from django.utils import timezone
from exports.models import Export, Translation

from django_live_progress.tree import StepProgress, TaskWindow, job_window


@pytest.mark.django_db
def test_preview_both_ends_of_the_queue_and_expand_one_job():
    now = timezone.now()
    jobs = [
        Export.objects.create(label=language, created_at=now - timedelta(minutes=i))
        for i, (language, _) in enumerate(global_settings.LANGUAGES[:16])
    ]
    # Editing an old job cannot move it to the front of the queue.
    Export.objects.filter(pk=jobs[-1].pk).update(modified_at=now + timedelta(minutes=1))
    scope = Export.objects.all()

    def window(expanded):
        return job_window(
            scope,
            [("queued", scope, 16)],
            expanded=expanded,
            fields=("id", "status", "label"),
            header_fields=("id", "status"),
            queue_fields=("created_at",),
            hidden_url=lambda status: f"?status={status}",
        )

    rows, preview, hidden = window("")
    assert [row["id"] for row in rows] == [job.pk for job in jobs[:3]]
    assert [row["id"] for row in preview] == [job.pk for job in jobs[3:5] + jobs[-5:]]
    assert hidden == [{"status": "queued", "count": 6, "url": "?status=queued"}]
    rows, selected, counts = window(str(jobs[4].pk))
    assert [row["label"] for row in rows if "label" in row] == [jobs[4].label]
    assert selected == preview
    assert counts == hidden
    scope.filter(pk__in=[job.pk for job in jobs[10:]]).delete()
    assert window("").hidden == []


@pytest.mark.django_db
def test_started_jobs_stay_in_place_and_only_one_loads_details():
    jobs = [Export.objects.create(label=code, status="started") for code, _ in global_settings.LANGUAGES[:4]]
    scope = Export.objects.all()
    visible = job_window(
        scope,
        [("started", scope, len(jobs))],
        expanded=str(jobs[0].pk),
        fields=("id", "status", "label"),
        header_fields=("id", "status"),
    )
    assert [row["id"] for row in visible.rows] == [job.pk for job in jobs]
    assert [row["label"] for row in visible.rows if "label" in row] == [jobs[0].label]


@pytest.mark.django_db
def test_shared_task_limit_prioritizes_running_and_focused_tasks():
    job = Export.objects.create(label="Django admin", status="started")
    other = Export.objects.create(label="Django forms", status="started")
    tasks = [Translation.objects.create(export=job, language=code, status="started") for code, _ in global_settings.LANGUAGES[:4]]
    queued = Translation.objects.create(export=other, language="es", status="queued")
    job_id, other_id = str(job.pk), str(other.pk)

    def window(expanded=""):
        return TaskWindow(
            Translation.objects.all(),
            job_ids=[job_id, other_id],
            detailed_ids=[other_id, job_id],
            job_field="export_id",
            queued_fields=("language",),
            limit=2,
            expanded=expanded,
            hidden_url=lambda key, status: f"?export={key}&status={status}",
        )

    visible = window()
    assert visible.queued == []
    assert visible.counts == {job_id: {"started": 4}, other_id: {"queued": 1}}
    assert visible.hidden[other_id] == [{"status": "queued", "count": 1, "url": f"?export={other_id}&status=queued"}]
    live = {str(tasks[2].pk), str(tasks[3].pk)}
    displayed = visible.display(("language",), active_ids=live, focus=str(tasks[1].pk))
    assert displayed.detail_ids == [str(tasks[2].pk), str(tasks[1].pk)]
    assert displayed.by_job[job_id][0]["language"] == tasks[2].language
    expanded = window(f"{other_id}:queued")
    assert [row["id"] for row in expanded.queued] == [str(queued.pk)]
    displayed = expanded.display(("language",), active_ids=live)
    assert displayed.ids == [str(tasks[2].pk), str(tasks[3].pk), str(queued.pk)]
    assert displayed.by_id[str(queued.pk)]["export_id"] == other_id
    assert expanded.hidden[other_id] == []


def test_progress_accounts_for_unreported_steps_and_caps_running_time():
    now = timezone.now()
    steps = StepProgress(expected=4)
    steps.add({"status": "succeeded"}, started_at=now - timedelta(seconds=1.24), ended_at=now)
    steps.add({"status": "started"}, started_at=now - timedelta(seconds=10), timeout=5, now=now)
    steps.add({"status": "failed"})
    assert [step["status"] for step in steps.items] == ["succeeded", "started", "failed"]
    assert steps.items[0]["elapsed"] == 1.2
    assert steps.items[1]["progress"] == 99
    assert steps.progress == 74
    assert (steps.total, steps.completed, steps.failed, steps.pending) == (4, 1, 1, 1)


@pytest.mark.django_db
def test_current_results_keep_finished_outputs_across_a_retry():
    from django_live_progress.tree import StepResults

    now = timezone.now()
    started = now - timedelta(minutes=1)
    job = Export.objects.create(label="Django admin")
    rows = Translation.objects.filter(export=job)
    old = started - timedelta(minutes=1)
    Translation.objects.create(export=job, language="es", status="succeeded", start_ts=old, end_ts=old)
    Translation.objects.create(export=job, language="fr", status="started", start_ts=started)
    finished = Translation.objects.create(export=job, language="it", status="succeeded", start_ts=started, end_ts=started)
    active = Translation.objects.create(export=job, language="de", status="started", start_ts=now)
    results = StepResults(
        rows.order_by("id"),
        key=lambda row: (row.language, None),
        since=started,
        attempt_started_at=now,
        active=("started", "queued"),
        final=("succeeded", "failed"),
    )
    assert list(results.ordered()) == [active, finished]
    assert results.successful == [finished]


def test_process_steps_show_local_pid_and_keep_elapsed_time_after_exit():
    import socket
    import subprocess
    import sys

    from django_live_progress.tree import ProcessSteps

    hostname = socket.gethostname()
    steps = ProcessSteps(hostname)
    started = timezone.now()
    with subprocess.Popen([sys.executable, "-m", "zipfile", "-h"], stdout=subprocess.PIPE) as process:
        row = {"id": str(process.pid), "pid": process.pid, "machine_id": hostname, "started_at": started, "ended_at": None}
        steps.add("zip", row, running=True, status="started", ended_at=None)
        stdout, _ = process.communicate()
        assert process.returncode == 0 and b"zipfile" in stdout
    ended = timezone.now()
    row["ended_at"] = ended
    steps.add("zip", row, running=False, status="succeeded", ended_at=ended)
    running, done = steps.for_run("zip", started)
    assert running["pid"] == process.pid
    assert running["started_at"] == started.isoformat()
    assert "pid" not in done and done["elapsed"] == round((ended - started).total_seconds(), 1)
    assert list(steps.for_run("zip", ended)) == [done]


def test_preview_priority_and_recent_images_are_independent_per_tab():
    from django_live_progress.tree import Previews

    started = timezone.now()
    recent = started + timedelta(seconds=2)
    previews = Previews(["stream", "frames"])
    previews.record("es", "stream", started, "local", label="Open preview")
    previews.record("es", "frames", recent, "local", label="Export")
    previews.record("fr", "stream", recent, "local")
    assert previews.running["es"].source == "stream"
    assert previews.latest["es"][1] == "Export"
    previews.image("es", started, "preview", lambda: "es.png")
    previews.image("fr", started, "preview", lambda: "fr.png")
    previews.image("it", recent, "preview", lambda: "it.png")
    assert previews.ids == {"es", "fr", "it"}
    assert previews.live_ids == {"fr"}
    previews.loaded("fr", started)
    assert "fr" not in previews.loaded_at
    previews.loaded("fr", recent)
    assert previews.loaded_at["fr"] == recent.timestamp()
    assert previews.images["es"] == ("preview", "es.png")
    assert previews.ids == {"es", "fr", "it"}


@pytest.mark.django_db
def test_collapsed_tabs_fetch_labels_from_authorized_tasks_only(django_assert_num_queries):
    from django_live_progress.tree import Previews

    job = Export.objects.create(label="Django admin", status="started")
    visible = Translation.objects.create(export=job, language="es", status="started")
    hidden = Translation.objects.create(export=job, language="fr", status="started")
    authorized = Translation.objects.filter(language="es")
    tasks = TaskWindow(
        authorized,
        job_ids=[str(job.pk)],
        detailed_ids=[],
        queued_fields=("language",),
        hidden_url=lambda key, status: f"?export={key}&status={status}",
        job_field="export_id",
    )
    displayed = tasks.display(("language",), active_ids=set())
    assert displayed.ids == []
    previews = Previews(["stream"])
    for task in (visible, hidden):
        previews.record(str(task.pk), "stream", timezone.now(), "local")
    with django_assert_num_queries(1):
        tabs = list(previews.tabs(displayed, authorized, fields=("language",)))
    assert [(key, row["language"]) for key, row in tabs] == [(str(visible.pk), "es")]
    assert displayed.ids == []


@pytest.mark.django_db
def test_job_window_starts_with_running_jobs_then_paused_then_queued():
    paused = Export.objects.create(label="Django admin", status="paused")
    queued = Export.objects.create(label="Django forms")
    started = Export.objects.create(label="Django messages", status="started")
    jobs = Export.objects.all()
    sections = [(status, jobs.filter(status=status), None) for status in ("started", "paused", "queued")]
    fields = ("id", "status", "label")
    window = job_window(
        jobs,
        sections,
        fields=fields,
        header_fields=("id", "status"),
        hidden_url=lambda status: f"?status={status}",
        count_key="exports",
    )
    assert [row["id"] for row in window.rows] == [started.pk, paused.pk, queued.pk]
    assert window.hidden == []
