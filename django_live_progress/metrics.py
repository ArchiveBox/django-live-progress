"""Resource sampling for workers, their child processes and remote hosts."""

import asyncio
from collections import Counter, defaultdict
from time import monotonic, time

import psutil


def process_usage(processes, cpu_capacity):
    # Walk the runner once per sample. Jobs can share the Python parent,
    # so charging its descendants to every job would double count them.
    children = defaultdict(list)
    runner = psutil.Process()
    for process in runner.children(recursive=True):
        try:
            children[process.ppid()].append(process)
        except (psutil.Error, OSError):
            continue
    roots = {p.pid for p in processes if p.returncode is None}
    pending = [process for process in children[runner.pid] if process.pid in roots]
    ram = 0
    cpu = {}
    while pending:
        process = pending.pop()
        pending.extend(children[process.pid])
        try:
            with process.oneshot():
                times = process.cpu_times()
                ram += process.memory_info().rss
                # psutil identities include creation time, so PID reuse cannot
                # turn an old process's accumulated CPU time into a new reading.
                cpu[process] = times.user + times.system
        except (psutil.Error, OSError):
            continue
    # The web UI may be on another machine. Read quotas on the runner in
    # this same background sample so changing a container limit takes effect.
    return ram, cpu, cpu_capacity()


async def sample_usage(processes, cpu_capacity):
    # Yield memory in bytes and CPU usage as a percentage for running subprocesses and their children.
    #
    # Pass a mapping of IDs to subprocesses and a function that returns the available CPU count.
    # Use `async for` to receive samples. A sample is `None` when usage cannot be calculated.
    previous = {}
    last = monotonic()
    while True:
        await asyncio.sleep(3 if previous else 1)
        children = tuple(processes.values())
        ram, cpu, capacity = await asyncio.to_thread(process_usage, children, cpu_capacity) if children else (0, {}, None)
        now = monotonic()
        if cpu and capacity:
            # The sampler starts before the first process starts.
            # New processes contribute all CPU time up to this sample.
            used = sum(max(0, seconds - previous.get(process, 0)) for process, seconds in cpu.items())
            yield {
                "sampled_at": time(),
                "ram_bytes": ram,
                "cpu_percent": 100 * (used / (now - last)) / capacity,
            }
        else:
            yield None
        previous, last = cpu, now


def node_health(nodes, rates, since, *, health_warning, low_disk_gb, unit="tasks"):
    # Summarize worker health with totals, a label and one row per machine.
    #
    # Pass `(id, hostname, stats)` tuples and a mapping of IDs to work rates. The summary flags samples older than
    # `since`, high memory pressure, low disk space and high CPU load reported by `health_warning`.
    warnings = Counter()
    rows = []
    for pk, hostname, stats in nodes:
        stats = stats if isinstance(stats, dict) else {}
        issues = {}
        row = {"hostname": hostname, unit: rates.get(pk, 0), "warnings": issues}
        rows.append(row)
        sampled = stats.get("sampled_at")
        if not isinstance(sampled, (int, float)) or sampled < since.timestamp():
            row["status"] = "stale stats" if sampled else "no stats"
            warnings[row["status"]] += 1
            continue

        # Check each resource independently; one node can be short of both
        # RAM and disk. Older peers may lack pressure or container quotas.
        pressure = stats.get("pressure_percent")
        ram = pressure.get("memory") if isinstance(pressure, dict) else None
        if isinstance(ram, (int, float)):
            row["ram"] = ram
            if ram > 90:
                issues["ram"] = "high memory pressure"
        load = stats.get("cpu_load")
        cores = stats.get("cpu_capacity") or stats.get("cpu_count")
        if isinstance(load, (list, tuple)) and len(load) >= 3 and isinstance(load[2], (int, float)) and isinstance(cores, (int, float)):
            row.update(load=load[2], cores=cores)
            if health_warning({"cpu_load": load, "cpu_count": cores})["mode"]:
                issues["cpu"] = "high load"
        # Data and scratch can be separate mounts. Report the bottleneck
        # in free bytes and use that same drive's utilization for warnings.
        disks = [(free, name) for name in ("data", "tmp") if isinstance(free := stats.get(f"disk_{name}_free_gb"), (int, float))]
        if disks:
            free, name = min(disks)
            row["disk"] = free
            used = stats.get(f"disk_{name}_used_pct")
            if free < low_disk_gb or (isinstance(used, (int, float)) and used > 90):
                issues["disk"] = "low disk"
        if not any(key in row for key in ("load", "ram", "disk")):
            row["status"] = "no stats"
            warnings["no stats"] += 1
        warnings.update(issues.values())
    healthy = sum(not row["warnings"] and not row.get("status") for row in rows)
    prefix = f"{healthy}/" if warnings else ""
    label = f"{prefix}{len(nodes)} nodes healthy" + "".join(f" | {count} {reason}" for reason, count in warnings.items())
    # Missing readings belong in the summary but do not indicate resource pressure.
    return {"count": len(nodes), "healthy": healthy, "label": label, "rows": rows, "warning": any(row["warnings"] for row in rows)}
