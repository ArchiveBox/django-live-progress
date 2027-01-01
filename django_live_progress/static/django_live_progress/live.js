window.LiveProgress = function(configure = () => ({})) {
    const monitor = document.getElementById('progress-monitor');
    // Opening another page can remove the panel before this deferred script runs.
    if (!monitor) return;
    // A server-rendered queue can start visible and become idle after a poll.
    // Dedicated task pages keep their controls even when no work remains.
    const hideWhenIdle = monitor.hasAttribute('data-hide-when-idle') || monitor.classList.contains('empty');
    const collapseBtn = document.getElementById('progress-collapse');
    const treeContainer = document.getElementById('tree-container');
    const jobTree = monitor.querySelector('.job-tree');
    const idleMessage = document.getElementById('idle-message');
    // Reuse the toolbar artwork without copying its interactive controls into each job.
    const cpuIcon = monitor.querySelector('#metric-cpu svg').innerHTML;
    const clockIcon = monitor.querySelector('#metric-io-delay svg').innerHTML;
    const diskIcon = monitor.querySelector('#metric-disk svg').innerHTML;
    const taskIcon = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8L14 2Zm0 0v6h6M8 12h8m-8 4h6"/>';

    let pollInterval = null;
    let pollDelayMs = 1000;
    let latestMetrics = null;
    let latestStorage = null;
    let renderedMetricsSample = null;
    // Step and task timings come from the server's clock. Measure elapsed
    // time against it, not the browser's, which may run ahead or behind.
    let serverClockOffsetMs = 0;
    function serverNowMs() {
        return Date.now() + serverClockOffsetMs;
    }
    let idleTicks = 0;
    // The panel opens on every page as the viewer last left it; the page's own
    // default applies only until they first toggle it.
    const collapsedStorageKey = 'progress-monitor-collapsed';
    let isCollapsed = monitor.classList.contains('collapsed');
    function rememberCollapsed(collapsed) {
        try { localStorage.setItem(collapsedStorageKey, String(collapsed)); } catch (e) {}
    }

    function buildApiHeaders() {
        const headers = {'Content-Type': 'application/json', ...options.headers?.()};
        const csrfToken = getCSRFToken();
        if (csrfToken) headers['X-CSRFToken'] = csrfToken;
        return headers;
    }
    function getCSRFToken() {
        const input = document.querySelector('input[name="csrfmiddlewaretoken"]');
        if (input && input.value) return input.value;
        const cookie = document.cookie.split('; ').find(part => part.startsWith('csrftoken='));
        return cookie ? decodeURIComponent(cookie.slice('csrftoken='.length)) : '';
    }
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, char => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
        }[char]));
    }
    function escapeAttr(value) {
        return escapeHtml(value).replace(/`/g, '&#96;');
    }
    function sameProgressNode(current, next) {
        if (current.nodeType !== next.nodeType) return false;
        if (current.nodeType !== Node.ELEMENT_NODE) return true;
        if (current.tagName !== next.tagName) return false;
        for (const key of ['jobId', 'taskId', 'targetId', 'stepKey', 'stableMedia']) {
            if ((current.dataset[key] || next.dataset[key]) && current.dataset[key] !== next.dataset[key]) return false;
        }
        // SVG icons expose className as an SVGAnimatedString. classList
        // gives the same first token for HTML and SVG on every poll.
        return current.classList[0] === next.classList[0];
    }
    function reconcileProgressNode(current, next) {
        if (current.nodeType === Node.TEXT_NODE) {
            if (current.textContent !== next.textContent) current.textContent = next.textContent;
            return;
        }
        if (current.nodeType !== Node.ELEMENT_NODE) return;
        if (options.preserveNode?.(current, next)) return;
        for (const attr of Array.from(current.attributes)) {
            if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
        }
        for (const attr of Array.from(next.attributes)) {
            if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
        }
        reconcileProgressChildren(current, next);
    }
    function reconcileProgressChildren(current, next) {
        let position = 0;
        const nextNodes = Array.from(next.childNodes);
        while (position < nextNodes.length) {
            const nextChild = nextNodes[position];
            const child = current.childNodes[position];
            if (!child) {
                current.appendChild(nextChild);
            } else if (sameProgressNode(child, nextChild)) {
                reconcileProgressNode(child, nextChild);
            } else {
                const laterNext = nextNodes.slice(position + 1);
                const neededLater = laterNext.some(node => sameProgressNode(child, node));
                const separator = child.nodeType === Node.TEXT_NODE && !child.textContent.trim();
                const hasLaterMatch = (!neededLater || separator)
                    && Array.from(current.childNodes).slice(position + 1).some(node => sameProgressNode(node, nextChild));
                if (neededLater && !hasLaterMatch) {
                    // A new optional node (such as an icon) precedes the old
                    // one. Insert it without detaching the old loaded image.
                    current.insertBefore(nextChild, child);
                } else if (hasLaterMatch) {
                    // Remove the obsolete node and retry this position. Whitespace
                    // or another keyed row may still precede the matching node.
                    child.remove();
                    continue;
                } else {
                    child.replaceWith(nextChild);
                }
            }
            position += 1;
        }
        while (current.childNodes.length > position) current.lastChild.remove();
    }
    function replaceJobTree(html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        reconcileProgressChildren(jobTree, template.content);
    }
    function formatDuration(seconds) {
        seconds = Math.max(0, Math.floor(seconds || 0));
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = seconds % 60;
        if (hours > 0) return `${hours}hr ${minutes}m ${secs}s`;
        if (minutes > 0) return `${minutes}m ${secs}s`;
        return `${secs}s`;
    }

    function jobDuration(seconds, exact = false) {
        if (seconds == null) return '…';
        // Keep the elapsed time compact without rounding down a custom limit.
        for (const [unit, size] of [['d', 86400], ['hr', 3600], ['m', 60]]) {
            if (seconds >= size && (!exact || seconds % size === 0)) return Math.floor(seconds / size) + unit;
        }
        return Math.floor(seconds) + 's';
    }

    function durationText(startedAt) {
        const startedMs = Date.parse(startedAt || '');
        if (!Number.isFinite(startedMs)) return '';
        return formatDuration((serverNowMs() - startedMs) / 1000);
    }

    function renderStatusBadge(status = 'unknown') {
        // The progress bar already indicates a running task.
        if (status === 'started') return '';
        return `<span class="status-badge ${escapeAttr(status)}">${escapeHtml(status)}</span>`;
    }

    const relativeDate = new Intl.RelativeTimeFormat(undefined, {numeric: 'auto', style: 'short'});
    const localDate = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'medium'});
    const dateUnits = [
        ['year', 365 * 86400], ['month', 30 * 86400], ['week', 7 * 86400],
        ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1],
    ];

    function relativeCreatedAt(createdMs, nowMs = serverNowMs()) {
        const seconds = (createdMs - nowMs) / 1000;
        const [unit, size] = dateUnits.find(([, size]) => Math.abs(seconds) >= size) || dateUnits.at(-1);
        return relativeDate.format(Math.trunc(seconds / size), unit);
    }

    function renderDurationBadge(startedAt) {
        const text = durationText(startedAt);
        if (!text) return '';
        return `<span class="duration-badge" data-started-at="${escapeAttr(startedAt)}" title="Duration">${escapeHtml(text)}</span>`;
    }

    // Steps run from under a second to many minutes. A log scale keeps both
    // ends distinguishable; anything past five minutes simply hits the cap.
    const stepScaleMaxSeconds = 300;
    function stepWidthScale(seconds) {
        return Math.min(1, Math.log1p(Math.max(0, seconds)) / Math.log1p(stepScaleMaxSeconds));
    }

    // Keep each step in the same cell as its process finishes and its
    // output arrives, even when several tasks have steps with the same name.
    function stepKeyFor(scopeId, step) {
        return `${scopeId}|${step.name || ''}|${step.label || step.order || ''}`;
    }

    // A step's duration only ever grows. Running steps are extrapolated between
    // polls, so a finish is seen up to a poll late and its recorded span is a
    // little shorter than what was already shown: keep the longest shown.
    const stepSeconds = new Map();
    function shownStepSeconds(stepKey, seconds) {
        const shown = Math.max(stepSeconds.get(stepKey) || 0, seconds);
        stepSeconds.set(stepKey, shown);
        return shown;
    }

    // Badges keep the slot they first appeared in: unseen steps are appended in
    // execution order, never inserted.
    const stepOrder = new Map();
    let nextStepOrder = 0;
    function orderedSteps(scopeId, steps) {
        const keyed = steps.map((step) => ({step, key: stepKeyFor(scopeId, step)}));
        keyed.filter(({key}) => !stepOrder.has(key))
            .sort((a, b) => (a.step.order || a.step.name || '').localeCompare(b.step.order || b.step.name || ''))
            .forEach(({key}) => stepOrder.set(key, nextStepOrder++));
        return keyed.sort((a, b) => stepOrder.get(a.key) - stepOrder.get(b.key));
    }

    function pruneStepState() {
        const scopes = new Set(Array.from(jobTree.querySelectorAll('.step-list[data-step-scope]'), (list) => list.dataset.stepScope));
        for (const state of [stepSeconds, stepOrder]) {
            for (const stepKey of state.keys()) {
                if (!scopes.has(stepKey.split('|')[0])) state.delete(stepKey);
            }
        }
    }

    function stepSecondsText(seconds) {
        // formatDuration floors to whole seconds; most steps finish in less.
        return seconds < 10 ? `${Math.max(0, seconds).toFixed(1)}s` : formatDuration(seconds);
    }

    // While running, count whole seconds so the tick reads steadily.
    function stepCellTime(seconds, running) {
        return running && seconds < 10 ? `${Math.floor(seconds)}s` : stepSecondsText(seconds);
    }

    function stepTimingTitle(baseTitle, seconds, running, timeout) {
        if (running) return `${baseTitle}\nrunning ${stepSecondsText(seconds)}${timeout ? ` of ${timeout}s timeout` : ''}`;
        return `${baseTitle}\ntook ${stepSecondsText(seconds)}`;
    }

    function updateDurationBadges() {
        for (const date of jobTree.querySelectorAll('time[data-created-ms]')) {
            const text = relativeCreatedAt(Number(date.dataset.createdMs));
            if (date.textContent !== text) date.textContent = text;
        }
        document.querySelectorAll('#progress-monitor .duration-badge[data-started-at]').forEach((badge) => {
            const text = durationText(badge.dataset.startedAt);
            if (text) badge.textContent = text;
        });
        // Running steps grow every tick from their start time, between polls.
        document.querySelectorAll('#progress-monitor .step-badge[data-started-at]').forEach((badge) => {
            const startedMs = Date.parse(badge.dataset.startedAt);
            if (!Number.isFinite(startedMs)) return;
            const seconds = shownStepSeconds(badge.dataset.stepKey, (serverNowMs() - startedMs) / 1000);
            badge.style.setProperty('--step-scale', stepWidthScale(seconds).toFixed(3));
            const time = badge.querySelector('.badge-time');
            if (time) time.textContent = stepCellTime(seconds, true);
            badge.title = stepTimingTitle(badge.dataset.stepTitle || '', seconds, true, Number(badge.dataset.timeout) || 0);
        });
    }

    let latestTree;
    let expandedJob = 'auto';
    let settingsJob = '';
    function selectJob(id, taskId, fromTree = false, focus = false) {
        if (focus) expandedTask = focusTask = taskId;
        else if (focusTask !== taskId) focusTask = '';
        const changed = id !== expandedJob;
        expandedJob = id;
        options.onSelect?.(latestTree, taskId);
        if (changed) {
            settingsJob = '';
            expandedTaskBucket = '';
            expansionFocus = null;
        }
        if (changed || fromTree) renderTree(latestTree);
        if (changed) fetchProgress();
        // Keep the clicked row in place when selection starts inside the tree.
        if (taskId && !fromTree) {
            const card = jobTree.querySelector('[data-job-id="' + id + '"]');
            if (card) treeContainer.scrollTop += card.getBoundingClientRect().top - treeContainer.getBoundingClientRect().top;
        }
    }

    function renderStep(step, stepKey) {
        const status = step.status || 'queued';
        const background = step.background;
        // A running step's icon is a CSS spinner; every glyph fits one fixed slot.
        const icon = status === 'started' ? '' :
                    status === 'succeeded' ? '✓' :
                    status === 'failed' ? '✕' :
                    status === 'backoff' ? '↻' :
                    status === 'skipped' ? '–' :
                    options.stepIcon?.(step) || escapeHtml(step.icon || '•');
        const href = step.output_url || step.admin_url || '';
        const hrefAttr = href ? ` href="${escapeAttr(href)}"` : '';
        const baseTitle = step.title || step.label || step.name || '';
        const startedMs = status === 'started' ? Date.parse(step.started_at || '') : NaN;
        const running = Number.isFinite(startedMs);
        const rawSeconds = running ? (serverNowMs() - startedMs) / 1000 : step.elapsed;
        const timed = typeof rawSeconds === 'number';
        const seconds = timed ? shownStepSeconds(stepKey, rawSeconds) : null;
        const title = timed ? stepTimingTitle(baseTitle, seconds, running, step.timeout) : baseTitle;
        const timingAttrs = (timed ? ` style="--step-scale: ${stepWidthScale(seconds).toFixed(3)};"` : '')
            + (running ? ` data-started-at="${escapeAttr(step.started_at)}" data-step-title="${escapeAttr(baseTitle)}" data-timeout="${escapeAttr(step.timeout || '')}"` : '');

        // Always an <a> (a plain one without href) so a step's node is never
        // swapped for another element when its output link appears.
        return `<a class="step-badge ${options.stepClass || ''} ${escapeAttr(status)}${step.dependent ? ' dependent' : ''}${background ? ' bg' : ''}" data-step-key="${escapeAttr(stepKey)}"${hrefAttr} title="${escapeAttr(title)}"${timingAttrs}><span class="badge-icon">${icon}</span><span class="badge-label">${escapeHtml(step.label || step.name || 'unknown')}</span><span class="badge-time">${timed ? stepCellTime(seconds, running) : ''}</span><span class="badge-bar"></span></a>`;
    }

    function renderStepList(scopeId, steps) {
        return `<div class="step-list ${options.stepListClass || ''}" data-step-scope="${escapeAttr(scopeId)}">${orderedSteps(scopeId, steps).map(({step, key}) => renderStep(step, key)).join('')}</div>`;
    }

    let expandedTask = '';
    let focusTask = '';
    const retryDate = new Intl.RelativeTimeFormat(undefined, {numeric: 'always'});

    function retryLabel(until) {
        const seconds = Math.ceil((until - serverNowMs()) / 1000);
        if (seconds <= 0) return 'queued';
        // Keep day-level precision for the default rule's 4- and 16-day waits.
        const [unit, size] = dateUnits.find(([unit, size]) => unit !== 'week' && seconds >= size);
        return 'Retry ' + retryDate.format(Math.round(seconds / size), unit);
    }

    function rateLimitLabel(until) {
        const seconds = Math.ceil((until - serverNowMs()) / 1000);
        if (seconds <= 0) return 'queued';
        const [unit, suffix] = seconds >= 86400 ? [86400, 'd'] : seconds >= 3600 ? [3600, 'h'] : seconds >= 60 ? [60, 'm'] : [1, 's'];
        return `Rate limited - ${Math.round(seconds / unit)}${suffix}`;
    }

    // Both views share the server clock and existing tick. Never poll for an ETA.
    function updateRateLimitBadges() {
        document.querySelectorAll('[data-rate-limited-until], [data-retry-at]').forEach(badge => {
            const label = badge.dataset.retryAt ? retryLabel(badge.dataset.retryAt) : rateLimitLabel(badge.dataset.rateLimitedUntil);
            if (label === 'queued') {
                badge.removeAttribute('data-rate-limited-until');
                badge.removeAttribute('data-retry-at');
                badge.removeAttribute('title');
            }
            if (badge.textContent !== label) badge.textContent = label;
        });
    }

    function setOrchestratorState(state, label) {
        const dot = document.getElementById('orchestrator-dot');
        dot.classList.remove('stopped', 'idle', 'running', 'error');
        dot.classList.add(state);
        document.getElementById('orchestrator-text').textContent = label;
        return dot;
    }

    const metricStrip = monitor.querySelector('.metric-strip');
    const nodeBadge = document.getElementById('metric-nodes');
    // The collapsed strip clips overflowing badges. Use the top layer so
    // tooltips stay visible even when the monitor docks at the bottom.
    function metricTooltip(id) {
        if (!HTMLElement.prototype.showPopover) return null;
        const tooltip = document.createElement('div');
        tooltip.id = id;
        tooltip.popover = 'manual';
        tooltip.setAttribute('role', 'tooltip');
        monitor.append(tooltip);
        return tooltip;
    }
    const nodeTooltip = metricTooltip('metric-nodes-tooltip');
    const textTooltip = metricTooltip('metric-tooltip');
    let tooltipBadge;
    function hideMetricTooltip() {
        if (!tooltipBadge) return;
        (tooltipBadge === nodeBadge ? nodeTooltip : textTooltip).hidePopover();
        tooltipBadge = null;
    }
    function showMetricTooltip(badge) {
        const tooltip = badge === nodeBadge ? nodeTooltip : textTooltip;
        if (!tooltip || tooltipBadge === badge) return;
        hideMetricTooltip();
        tooltipBadge = badge;
        if (tooltip === textTooltip) tooltip.textContent = badge.title;
        const rect = badge.getBoundingClientRect();
        tooltip.showPopover();
        const left = Math.min(rect.left, innerWidth - tooltip.offsetWidth - 8);
        const top = rect.bottom + 6 + tooltip.offsetHeight <= innerHeight
            ? rect.bottom + 6 : rect.top - tooltip.offsetHeight - 6;
        tooltip.style.left = Math.max(8, left) + 'px';
        tooltip.style.top = Math.max(8, top) + 'px';
    }
    nodeBadge.addEventListener('mouseenter', () => showMetricTooltip(nodeBadge));
    nodeBadge.addEventListener('mouseleave', hideMetricTooltip);
    nodeBadge.addEventListener('focus', () => showMetricTooltip(nodeBadge));
    nodeBadge.addEventListener('blur', hideMetricTooltip);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hideMetricTooltip(); });
    window.addEventListener('scroll', hideMetricTooltip, true);
    window.addEventListener('resize', hideMetricTooltip);

    // A tablet can switch between a mouse and touch. Remember the pointer
    // for browsers that deliver a tap's final click as a MouseEvent.
    let pointerType;
    document.addEventListener('pointerdown', event => {
        pointerType = event.pointerType;
        if (event.pointerType === 'touch' || !nodeBadge.contains(event.target)) hideMetricTooltip();
    });
    metricStrip.addEventListener('click', event => {
        const badge = event.target.closest('.metric-badge');
        if (!badge) return;
        if ((event.pointerType || pointerType) === 'touch') {
            // The node count and storage usage share a border but have
            // independent tooltips. Include the padding around their icons.
            const metric = event.target.closest('#metric-nodes, #metric-size')
                || badge.querySelector(':scope > span[tabindex]:not([hidden])') || badge;
            showMetricTooltip(metric);
        } else if (collapseBtn.getClientRects().length) {
            hideMetricTooltip();
            toggleDetails();
        }
    });

    function renderNodes(nodes) {
        // Keep the badge accessible and provide a text fallback on browsers
        // without popovers. Only the table carries visual warning colors.
        // During a rolling upgrade a peer may still send a plain summary.
        if (!nodes.rows) {
            metricBadge('nodes', nodes.count, nodes.label, nodes.warning ? 'warning' : '');
            if (nodeTooltip) nodeTooltip.textContent = nodes.label;
            return;
        }
        const lines = [nodes.label];
        const rows = nodes.rows.map(row => {
            const ram = row.ram == null ? '—' : `${Math.round(row.ram)}%`;
            const cpu = row.load == null ? '—' : `${row.load.toFixed(1)} / ${row.cores}`;
            const disk = row.disk == null ? '—' : `${row.disk.toFixed(1)} GiB`;
            const warnings = Object.values(row.warnings);
            const status = row.status || warnings.join(', ') || 'healthy';
            lines.push(`${row.hostname} · ${status} · ${row[options.rateKey || "tasks"]} ${options.rateLabel || "Tasks"}/hr · RAM ${ram} · CPU ${cpu} · ${disk} free`);
            const cell = (key, value) => `<td${row.warnings[key] ? ' class="error"' : ''}>${escapeHtml(value)}</td>`;
            return `<tr${warnings.length ? ' class="warning"' : ''}>
                <th scope="row">${escapeHtml(row.hostname)}</th>
                <td>${escapeHtml(row[options.rateKey || "tasks"])}</td>
                ${row.status ? `<td class="unavailable" colspan="3">${escapeHtml(row.status)}</td>`
                    : cell('ram', ram) + cell('cpu', cpu) + cell('disk', disk)}
            </tr>`;
        });
        metricBadge('nodes', nodes.count, lines.join('\n'), nodes.warning ? 'warning' : '');
        if (nodeTooltip) {
            nodeTooltip.innerHTML = `<table>
                <caption>${escapeHtml(nodes.label)}</caption>
                <thead><tr><th scope="col">Hostname</th><th scope="col">${options.rateLabel || "Tasks"}/hr</th>
                    <th scope="col" aria-label="RAM pressure, percent">RAM %</th>
                    <th scope="col" aria-label="15-minute load / available cores">CPU</th>
                    <th scope="col">Local disk space free</th></tr></thead>
                <tbody>${rows.join('')}</tbody>
            </table>`;
        }
    }

    function metricBadge(name, text, tooltip, health = '', sampleTimes = []) {
        const el = document.getElementById(`metric-${name}`);
        if (!el) return;
        el.hidden = text == null;
        el.querySelector('.metric-text').textContent = text;
        if (el !== nodeBadge || !nodeTooltip) el.title = tooltip;
        el.setAttribute('aria-label', text == null ? tooltip : `${text}. ${tooltip}`);
        el.classList.toggle('warning', health === 'warning');
        el.classList.toggle('error', health === 'error');
        if (sampleTimes.some(Boolean)) el.dataset.sampleTimes = JSON.stringify(sampleTimes.filter(Boolean));
    }

    function updateSampleAge(event) {
        const badge = event.target.closest('[data-sample-times]');
        if (!badge) return;
        const times = JSON.parse(badge.dataset.sampleTimes);
        let index = 0;
        badge.title = badge.title.replace(/Sampled \d+ seconds ago/g, () => `Sampled ${Math.max(0, Math.round(serverNowMs() / 1000 - times[index++]))} seconds ago`);
        badge.setAttribute('aria-label', `${badge.querySelector('.metric-text').textContent}. ${badge.title}`);
    }
    monitor.addEventListener('pointerover', updateSampleAge);
    monitor.addEventListener('focusin', updateSampleAge);

    function updateMetrics(data) {
        const telemetry = document.getElementById('progress-telemetry');
        telemetry.hidden = !data.is_admin;
        const storage = document.getElementById('metric-storage');
        if (!data.is_admin) {
            storage.hidden = true;
            return;
        }
        const metrics = data.metrics;
        const age = ts => ts ? Math.max(0, Math.round(serverNowMs() / 1000 - ts)) : null;
        const stale = !metrics || age(metrics.sampled_at) > 180;
        const system = metrics?.system || {};
        const systemStale = !system.sampled_at || age(system.sampled_at) > 180;
        // Tasks can stop or resume between minute-long throughput samples.
        const idle = data.tasks_active === 0;
        const sample = [metrics?.sampled_at, system.sampled_at, data.storage?.sampled_at, stale, systemStale, idle].join(':');
        // Samples change about once a minute. Keep their DOM and formatting
        // between progress polls; refresh relative age when a badge is inspected.
        if (sample === renderedMetricsSample) return;
        renderedMetricsSample = sample;
        const shortNumber = value => Number(value.toFixed(1)).toLocaleString();
        const gb = value => value == null ? '—' : `${shortNumber(value / 1e9)} GB`;
        const sampled = ts => ts ? `Sampled ${age(ts)} seconds ago.` : '';
        const rate = metrics?.throughput;
        // Zero completions have no finite interval. Keep the rolling hour for
        // the tooltip and queue ETA even while the workers are idle.
        if (rate) {
            const hourly = idle ? 0 : rate.successful;
            const seconds = hourly ? 3600 / hourly : 0;
            const interval = `~${seconds >= 1 ? Math.round(seconds) : seconds < 0.1 ? '<0.1' : shortNumber(seconds)}s/${options.unit || "task"}`;
            const perHour = `${hourly} ${options.rateLabel || "Tasks"}/hr`;
            const showInterval = hourly > 0 && hourly <= 60;
            const alternate = showInterval ? perHour : interval;
            metricBadge('throughput', hourly ? (showInterval ? interval : perHour) : null,
                `${hourly ? alternate + ' · ' : ''}${options.throughputTitle?.(rate) || 'Last hour · '+rate.successful+' tasks completed.'} ${sampled(metrics.sampled_at)}`, '', [metrics.sampled_at]);
        } else {
            document.getElementById('metric-throughput').hidden = true;
        }
        // Share one badge but keep the node list and the size's sample age
        // independently accessible. Either reading can arrive first.
        const nodes = !stale && metrics?.nodes;
        const showNodes = nodes?.count > 1;
        const storageBytes = data.storage?.bytes;
        const showSize = storageBytes >= 1024 ** 3;
        storage.hidden = !showNodes && !showSize;
        if (showNodes) {
            renderNodes(nodes);
        } else {
            nodeBadge.hidden = true;
        }
        if (showSize) {
            const unit = Math.min(4, Math.floor(Math.log2(storageBytes) / 10));
            const value = storageBytes / 1024 ** unit;
            const size = `${unit < 3 ? Math.round(value) : shortNumber(value)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
            metricBadge('size', size, `${options.sizeTitle || "Storage used."} ${sampled(data.storage.sampled_at)}`, '', [data.storage.sampled_at]);
        } else {
            document.getElementById('metric-size').hidden = true;
        }

        // Missing or expired counters say nothing about current resource health.
        const usedPercent = (free, total) => free != null && total > 0 ? 100 * (total - free) / total : 0;
        const pressure = percent => percent > 95 ? 'error' : percent > 90 ? 'warning' : '';
        const resource = (name, health, label, detail) => {
            if (systemStale || !health) {
                metricBadge(name, null, '', '', [system.sampled_at]);
                return;
            }
            metricBadge(name, label, `${detail} ${sampled(system.sampled_at)}`, health, [system.sampled_at]);
        };
        resource('cpu', pressure(system.cpu_percent), `CPU ${Math.round(system.cpu_percent)}%`,
            `1-minute ${system.usage_usec != null ? 'container CPU demand' : 'host load'} ${system.load_avg?.[0].toFixed(2)} / ${system.cpu_capacity} available cores.`);
        const host = usedPercent(system.memory_available_bytes, system.memory_total_bytes);
        const container = usedPercent(system.container_memory_available_bytes, system.container_memory_limit_bytes);
        const available = container > host ? system.container_memory_available_bytes : system.memory_available_bytes;
        resource('ram', pressure(Math.max(host, container)), `RAM ${gb(available)} free`,
            `Host RAM available · ${gb(system.memory_available_bytes)} of ${gb(system.memory_total_bytes)}.`
            + (system.container_memory_limit_bytes != null ? ` Container RAM available · ${gb(system.container_memory_available_bytes)} of ${gb(system.container_memory_limit_bytes)}.` : ''));
        const disk = usedPercent(system.disk_free_bytes, system.disk_total_bytes);
        resource('disk', pressure(disk), `${gb(system.disk_free_bytes)} free`,
            `${options.diskTitle || "Filesystem"} · ${shortNumber(disk)}% used of ${gb(system.disk_total_bytes)}.`);
        const io = !systemStale && system.io;
        // IOPS measures completed work. A quiet disk can have both low IOPS
        // and a single slow read. Only flag sustained, slow device activity.
        const slow = io?.mean_io_ms > 20 && io.busy_percent > 90;
        const iops = Math.round(io?.operations_per_second);
        const mount = io?.[options.storageMount || "storage"];
        const detail = io ? [
            slow && 'Slow I/O · more than 20 ms per operation and over 90% busy.',
            [io.device || 'Host total', `${shortNumber(io.bytes_per_second / 1e6)} MB/s`,
                io.mean_io_ms != null && `${io.mean_io_ms} ms per operation`,
                io.busy_percent != null && `${io.busy_percent}% busy`].filter(Boolean).join(' · '),
            [io.path, !io.device && io.mount_device, io.filesystem, io.mountpoint !== io.path && io.mountpoint && `mounted at ${io.mountpoint}`].filter(Boolean).join(' · '),
            mount && [mount.mountpoint, mount.device, mount.filesystem].filter(Boolean).join(' · '),
        ].filter(Boolean).join('\n') : '';
        metricBadge('iops', io?.busy_percent >= 90 && iops < 1000 ? `${iops} IOPS` : null, io ? `${detail}\n${sampled(system.sampled_at)}` : '',
            slow ? 'warning' : '', [system.sampled_at]);
        resource('io-delay', slow && 'warning', `I/O ${io?.mean_io_ms}ms`, detail);
    }

    function hasActivity(data) {
        return data.active_jobs?.length || data.jobs_queued || data.jobs_active ||
            data.tasks_queued || data.tasks_active || data.steps_queued || data.steps_active;
    }

    function updateProgress(data) {
        const serverMs = Date.parse(data.server_time || '');
        if (Number.isFinite(serverMs)) serverClockOffsetMs = serverMs - Date.now();
        if (data.is_admin) {
            options.onMetrics?.(data);
            latestMetrics = data.metrics || latestMetrics;
            latestStorage = data.storage || latestStorage;
            data.metrics = latestMetrics;
            data.storage = latestStorage;
        } else {
            latestMetrics = latestStorage = renderedMetricsSample = null;
        }
        updateMetrics(data);
        if (pollMode === 'summary' && data.is_admin) {
            // On a cold server the first request starts the shared sampler.
            // Pick up that first sample promptly, then use the slower cadence.
            if (firstSampleRetries > 0 && (!data.metrics || !data.storage)) {
                firstSampleRetries--;
                setPollingDelay(2000);
            } else {
                firstSampleRetries = 0;
                setPollingDelay(taskPoll ? 2000 : 5000);
            }
        }
        idleMessage.style.color = '';

        if (data.active_jobs && detailsVisible()) {
            idleTicks = hasActivity(data) ? 0 : idleTicks + 1;
            setPollingDelay(idleTicks > 5 ? 10000 : 2000);
        }
        // A passive poll can have fresh runner status without a queue sample.
        const status = document.getElementById('metric-status');
        if (data.tasks_queued == null) {
            setOrchestratorState(data.orchestrator_running ? 'idle' : 'stopped', data.orchestrator_running ? 'Runner online' : 'Waiting for activity');
            status.title = 'Runner status from the latest background check.';
            status.setAttribute('aria-label', status.textContent.trim());
            return;
        }

        // Reuse the existing progress counts; no additional polling or queries.
        const hasWorkers = data.total_workers > 0 || data.tasks_active > 0;

        if (hasWorkers) {
            setOrchestratorState('running', 'Running');
        } else if (!data.orchestrator_running) {
            setOrchestratorState('stopped', 'Waiting for activity');
        } else {
            setOrchestratorState('idle', 'Idle');
        }

        const count = value => value == null ? '—' : Number(value).toLocaleString();
        const hourlyRate = data.metrics?.throughput?.last_hour;
        let queueEta = '';
        if (data.tasks_queued > 0 && Number.isFinite(hourlyRate) && hourlyRate > 0
            && Date.now() / 1000 - data.metrics.sampled_at <= 180) {
            const minutes = Math.ceil(data.tasks_queued * 60 / hourlyRate);
            const parts = [
                [Math.floor(minutes / 1440), 'd'],
                [Math.floor(minutes % 1440 / 60), 'hr'],
                [minutes % 60, 'min'],
            ].filter(([value]) => value > 0).map(([value, unit]) => `${value}${unit}`);
            queueEta = ` (~${parts.join(' ')})`;
        }
        status.hidden = !data.tasks_queued && !data.tasks_active;
        document.getElementById('orchestrator-text').textContent = data.tasks_queued
            ? `${data.tasks_active ? count(data.tasks_active) + ' - ' : ''}${count(data.tasks_queued)} queued${queueEta}`
            : data.tasks_active ? `${count(data.tasks_active)} active` : '';
        status.title = options.statusTitle?.(data, hasWorkers, count) ||
            `Tasks: ${count(data.tasks_active)} active, ${count(data.tasks_queued)} queued.`;
        status.setAttribute('aria-label', `${status.textContent.trim()}. ${status.title}`);
        options.metrics?.(data, count, metricBadge);

        if (hideWhenIdle) {
            monitor.classList.toggle('empty', !hasActivity(data) && !metricStrip.querySelector('.metric-badge:not([hidden])'));
        }

        // Collapsed polls omit the tree (tree=0); keep the hidden DOM as-is.
        if (!data.active_jobs || !detailsVisible()) return;

        // Rank running steps first on entry. Subsequent step starts and
        // exits must not move a surviving card out from under the pointer.
        const positions = new Map((latestTree?.active_jobs || []).flatMap(c => c.active_tasks || [])
            .map((row, index) => [row.id || row[0], index]));
        const rank = row => Array.isArray(row) ? Infinity : positions.get(row.id) ?? positions.size;
        // A different node may still be sampling, or have an older result.
        // Keep the latest count until a fresh sample (including zero) arrives.
        const prior = new Map(latestTree?.active_jobs.map(c => [c.id, c]));
        for (const job of data.active_jobs) {
            job.active_tasks?.sort((a, b) => rank(a) - rank(b));
            const last = prior.get(job.id);
            if (last?.totals_sampled_at > (job.totals_sampled_at ?? 0)) {
                for (const key of options.totals || ['failed_tasks', 'totals_sampled_at']) {
                    if (last[key] !== undefined) job[key] = last[key];
                }
            }
        }
        latestTree = data;
        if (expandedJob && !data.active_jobs.some(job => job.id === expandedJob)) expandedJob = 'auto';
        options.onTree?.(data);
        renderTree(data);
    }

    function renderJob(job) {
        if (options.renderJob) return options.renderJob(job);
        const expanded = expandedJob === 'auto' ? !job.collapsed : expandedJob === job.id;
        const name = escapeHtml(job.label || job.id);
        const tasks = (job.active_tasks || []).map(task => {
            const open = expandedTask === task.id;
            return `<div class="task-item" data-task-id="${escapeAttr(task.id)}">
                <div class="task-header parallel">
                    <button type="button" class="task-toggle" aria-expanded="${open}">
                        <span class="task-title">${escapeHtml(task.label)}</span>
                        ${renderStatusBadge(task.status)}
                        <span class="progress-bar-container"><span class="progress-bar task" style="width:${Number(task.progress || 0)}%"></span></span>
                    </button>
                    ${renderDurationBadge(task.started)}
                </div>
                ${open && task.steps?.length ? renderStepList(task.id, task.steps) : ''}
            </div>`;
        }).join('');
        return `<div class="job-item ${expanded ? 'expanded' : 'compact'} ${escapeAttr(job.status)}" data-job-id="${escapeAttr(job.id)}">
            <div class="job-header">
                <button type="button" class="job-toggle" aria-expanded="${expanded}" aria-label="${name}"></button>
                <div class="job-header-link">
                    <div class="job-info">
                        <span class="job-label"><strong>${name}</strong></span>
                        <div class="job-stats">
                            ${renderStatusBadge(job.status)}
                            <span class="job-badge done">${Number(job.completed_tasks || 0)}/${Number(job.total_tasks || 0)}</span>
                            ${renderDurationBadge(job.started)}
                        </div>
                    </div>
                </div>
            </div>
            <div class="job-progress"><div class="progress-bar-container">
                <div class="progress-bar job" style="width:${Number(job.progress || 0)}%"></div>
            </div></div>
            ${expanded && tasks ? `<div class="job-body"><div class="task-list">${tasks}</div></div>` : ''}
        </div>`;
    }

    function renderTree(data) {
        options.beforeRender?.(data);
        if (data.active_jobs.length > 0) {
            idleMessage.style.display = 'none';
            const hidden = data.hidden_jobs || [];
            // Replace the selected queued job with its details in place, even
            // when all three regular slots are occupied by running jobs.
            const queuedJobs = new Map((data.queued_jobs || []).map(c => [c.id, {...c, status: 'queued', collapsed: true}]));
            const cards = [];
            for (const job of data.active_jobs) {
                if (queuedJobs.has(job.id)) queuedJobs.set(job.id, job);
                else cards.push(job);
            }
            // Tabular digits let all rows reserve the widest counters without
            // measuring the DOM on each poll or padding small jobs for 5-digit totals.
            let doneChars = 0;
            let failedChars = 0;
            for (const job of cards) {
                if (job.status !== 'started') continue;
                const total = job.total_tasks || 0;
                doneChars = Math.max(doneChars, `${job.completed_tasks || 0}/${total}`.length);
                if (job.failed_tasks) failedChars = Math.max(failedChars, String(job.failed_tasks).length);
            }
            jobTree.style.setProperty('--done-width', `${doneChars}ch`);
            jobTree.style.setProperty('--failed-width', failedChars ? `calc(${failedChars}ch + 28px)` : '0px');
            const queue = Array.from(queuedJobs.values(), job => renderJob(job));
            const more = hidden.filter(item => item.status === 'queued');
            // Some newest jobs already appear in cards. The five oldest
            // always end the queue, regardless of how many jobs are running.
            if (more.length) queue.splice(-5, 0, options.overflow?.(more, 'job') || '');
            const overflow = options.overflow?.(hidden.filter(item => item.status !== 'queued'), 'job') || '';
            replaceJobTree(cards.map(c => renderJob(c)).join('') + overflow + queue.join(''));
            if (focusTask) {
                const toggle = jobTree.querySelector(`[data-task-id="${focusTask}"] .task-toggle`);
                if (toggle) {
                    toggle.focus({preventScroll: true});
                    const row = toggle.closest('.task-item');
                    treeContainer.scrollTop += row.getBoundingClientRect().top - treeContainer.getBoundingClientRect().top;
                    focusTask = '';
                }
            }
        } else if (hasActivity(data)) {
            idleMessage.style.display = 'none';
            replaceJobTree(`<div class="idle-message">${escapeHtml(options.activity?.(data) || 'Waiting for tasks…')}</div>`);
        } else {
            idleMessage.style.display = '';
            idleMessage.innerHTML = options.idle?.(data) || 'No active jobs';
            replaceJobTree('');
        }

        options.afterRender?.();
        pruneStepState();
        updateDurationBadges();
    }

    const options = configure({
        monitor, jobTree, selectJob, detailsVisible, patchProgressItem, serverNowMs, escapeHtml, escapeAttr, localDate, relativeCreatedAt, formatDuration,
        renderStatusBadge, renderDurationBadge, renderStepList, jobDuration,
        get latestTree() { return latestTree; },
        cpuIcon, clockIcon, diskIcon, taskIcon, retryLabel, rateLimitLabel,
        get expandedJob() { return expandedJob; },
        get expandedTask() { return expandedTask; },
        get settingsJob() { return settingsJob; },
        get expandedTaskBucket() { return expandedTaskBucket; },
    });

    const progressEndpoint = new URL(monitor.dataset.progressEndpoint || '/progress.json', window.location.href);
    const taskPoll = progressEndpoint.searchParams.has(options.taskParam || 'task_id');
    progressEndpoint.searchParams.set('poll', '1');
    const detailPanel = monitor.querySelector('.progress-content');
    let onScreen = false;
    let detailOnScreen = false;
    let pollMode;
    let awayTimer = null;
    let backgroundPolling = false;
    let summaryViewportPause = false;
    let firstSampleRetries = 2;
    function detailsVisible() {
        return onScreen && detailOnScreen && !isCollapsed && !document.hidden;
    }
    let progressRequestInFlight = false;
    let lastSuccessfulPing = null;
    let slowSince = null;
    let actionPendingRefresh = false;
    let expandedTaskBucket = '';
    let expansionFocus = null;

    const webBadge = document.getElementById('metric-web');
    const showLastPing = options.showLastPing !== false;
    // The age of the last ping is public. Request failures, like latency,
    // belong with the server metrics shown only to administrators.
    if (!showLastPing) document.getElementById('progress-telemetry').append(webBadge);

    function updateLastPing() {
        // Both timestamps come from this browser. The server clock can change
        // between polls when a load balancer sends them to different hosts.
        metricBadge('web', relativeCreatedAt(lastSuccessfulPing, Date.now()),
            `Last successful ping · ${localDate.format(lastSuccessfulPing)}`, 'error');
    }

    function showProgressError(message) {
        slowSince = null;
        monitor.classList.remove('empty');
        const status = document.getElementById('metric-status');
        status.hidden = false;
        const label = showLastPing ? 'Server not responding' : 'Backend not responding';
        setOrchestratorState('error', label);
        status.setAttribute('aria-label', label);
        if (showLastPing && lastSuccessfulPing != null) updateLastPing();
        status.title = message || webBadge.title || label;
        idleMessage.textContent = status.title;
        idleMessage.style.color = 'light-dark(#b4232a, #ff9996)';
    }

    function fetchProgress() {
        // Opening the result replaces the queued task's progress panel.
        // Its interval and already-running fetch must stop using that old DOM.
        if (!monitor.isConnected) {
            stopPolling();
            return;
        }
        // Slow responses must not let the one-second timer queue more work
        // against the same endpoint. Release after errors too so polling recovers.
        if (progressRequestInFlight || (pollMode === 'away' && !backgroundPolling)) return;
        progressRequestInFlight = true;
        const requestStarted = performance.now();
        let httpStatus = null;
        // Bypass the browser cache before transmission: identical live polls in
        // other tabs can otherwise wait on its entry lock despite no-store responses.
        const omittedTree = !detailsVisible();
        const requestedBucket = expandedTaskBucket;
        const requestedJob = expandedJob;
        const selectionChanged = () => requestedBucket !== expandedTaskBucket || requestedJob !== expandedJob;
        const requestUrl = new URL(progressEndpoint);
        // After a successful PATCH, bypass any node's pre-action tree.
        if (actionPendingRefresh) {
            requestUrl.searchParams.set('poll', '0');
            actionPendingRefresh = false;
        }
        const sampledAt = Math.min(latestMetrics?.sampled_at || 0, latestStorage?.sampled_at || 0);
        if (!sampledAt || serverNowMs() / 1000 - sampledAt >= 60) requestUrl.searchParams.set('metrics', '1');
        const rows = !backgroundPolling && options.liveRows?.();
        if (rows?.length) requestUrl.searchParams.set('rows', rows);
        if (backgroundPolling) requestUrl.searchParams.set('background', '1');
        if (omittedTree) requestUrl.searchParams.set('tree', '0');
        else {
            options.detailsParams?.(requestUrl.searchParams, latestMetrics);
            requestUrl.searchParams.set(options.expandedParam || 'expanded_job', requestedJob);
            if (expandedTask && options.focusedTask === expandedTask) requestUrl.searchParams.set(options.focusParam || 'focus_task', expandedTask);
            if (requestedBucket) requestUrl.searchParams.set(options.moreParam || 'more_tasks', requestedBucket);
        }
        fetch(requestUrl, { credentials: 'same-origin', cache: 'no-store' })
            .then(response => {
                httpStatus = response.status;
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.json();
            })
            .then(data => {
                if (!monitor.isConnected) {
                    stopPolling();
                    return;
                }
                const now = performance.now();
                const responseMs = now - requestStarted;
                const transfer = `HTTP ${httpStatus} · ${Math.round(responseMs)} ms including network and JSON transfer.`;
                if (data.error) {
                    console.error('Progress API error:', data.error, data.traceback);
                    if (!showLastPing) metricBadge('web', 'Web error', `Last progress request · ${transfer}`, 'error');
                    showProgressError('API Error: ' + data.error);
                    return;
                }
                lastSuccessfulPing = Date.now();
                // Count consecutive slow responses, never time spent away from
                // the monitor or a single request that took ten seconds.
                if (pollMode === 'away' || responseMs <= 500) slowSince = null;
                else slowSince ??= now;
                const slow = data.is_admin && slowSince != null && now - slowSince >= 10000;
                // Use the server that answered this poll. Load balancing can
                // change it while the minute-long system sample stays cached.
                const hostname = slow && data.server_hostname;
                const latency = `${Math.round(responseMs)}ms`;
                metricBadge('web', slow ? latency : null,
                    `Last progress request${hostname ? ' · ' + hostname : ''} · ${transfer}`,
                    slow ? 'warning' : '');
                if (hostname) {
                    const host = document.createElement('span');
                    host.className = 'metric-hostname';
                    host.textContent = hostname;
                    document.querySelector('#metric-web .metric-text').append(' - ', host);
                }
                if (data.rows) {
                    options.updateRows?.(data.rows);
                    updateRateLimitBadges();
                }
                monitor.classList.toggle('is-guest', data.is_admin === false);
                if (pollMode !== 'away' && !document.hidden && options.reload?.(data, progressEndpoint)) {
                    stopPolling();
                    window.location.reload();
                    return;
                }
                if (actionPendingRefresh || (!omittedTree && selectionChanged())) return;
                const restoreExpansionFocus = expansionFocus && document.activeElement === expansionFocus.link;
                updateProgress(options.read ? options.read(data) : data);
                if (rows?.length && performance.now() < 4500) setPollingDelay(1000);
                if (expansionFocus?.bucket === requestedBucket && !omittedTree) {
                    if (restoreExpansionFocus && !expansionFocus.link.isConnected) {
                        const job = [...jobTree.querySelectorAll('.job-item')].find(item => item.dataset.jobId.replaceAll('-', '') === requestedBucket.split(':')[0]);
                        const row = [...job?.querySelectorAll('.task-item[data-task-id]') || []]
                            .find(item => !expansionFocus.visible.has(item.dataset.taskId));
                        row?.querySelector('a')?.focus({ preventScroll: true });
                    }
                    expansionFocus = null;
                }
            })
            .catch(error => {
                if (!monitor.isConnected) {
                    stopPolling();
                    return;
                }
                console.error('Progress fetch error:', error);
                if (showLastPing) {
                    showProgressError(httpStatus >= 400 ? error.message : null);
                } else {
                    metricBadge('web', httpStatus ? `Web HTTP ${httpStatus}` : 'Web unavailable',
                        `Last progress request failed after ${Math.round(performance.now() - requestStarted)} ms. ${new Date().toLocaleTimeString()}.`, 'error');
                    showProgressError('Fetch Error: ' + error.message);
                }
            })
            .finally(() => {
                progressRequestInFlight = false;
                // Expanded while a tree-less poll was in flight: load the tree now.
                if (actionPendingRefresh || (detailsVisible() && pollInterval && (omittedTree || selectionChanged()))) fetchProgress();
            });
    }

    function startPolling() {
        if (pollInterval || !monitor.isConnected) return;
        fetchProgress();
        pollInterval = setInterval(fetchProgress, pollDelayMs);
    }

    function stopPolling() {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
    }

    function setPollingDelay(ms) {
        if (pollDelayMs === ms) return;
        pollDelayMs = ms;
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = setInterval(fetchProgress, pollDelayMs);
        }
    }

    const metricBadges = metricStrip.querySelectorAll('.metric-badge');
    function fitMetricBadges() {
        if (!isCollapsed) return;
        // Keep overflow badges in layout so a shorter live value or a wider
        // viewport can reveal them again. Visibility also removes their tab stops.
        const strip = metricStrip.getBoundingClientRect();
        const overflow = Array.from(metricBadges, badge => {
            const box = badge.getBoundingClientRect();
            return box.right > strip.right || box.left < strip.left;
        });
        metricBadges.forEach((badge, index) => badge.classList.toggle('overflows-strip', overflow[index]));
    }
    const badgeObserver = new ResizeObserver(entries => {
        // Live polling can remove the tapped badge while its tooltip is open.
        if (tooltipBadge && !tooltipBadge.getClientRects().length) hideMetricTooltip();
        // Keep the last form controls above the mobile dock when alerts wrap.
        // The border box already includes the device's safe area.
        const dock = entries.find(entry => entry.target === monitor);
        if (dock && isCollapsed && monitor.parentElement?.id === 'container') {
            monitor.parentElement.style.setProperty('--progress-dock-height', `${dock.borderBoxSize[0].blockSize}px`);
        }
        fitMetricBadges();
    });
    badgeObserver.observe(monitor, {box: 'border-box'});
    badgeObserver.observe(metricStrip);
    metricBadges.forEach(badge => badgeObserver.observe(badge));

    function setCollapsedState(collapsed) {
        isCollapsed = collapsed;
        if (isCollapsed) {
            monitor.classList.add('collapsed');
            collapseBtn.textContent = 'Details';
            collapseBtn.setAttribute('aria-expanded', 'false');
            fitMetricBadges();
        } else {
            monitor.classList.remove('collapsed');
            collapseBtn.textContent = 'Hide';
            collapseBtn.setAttribute('aria-expanded', 'true');
        }
        visibilityChanged();
    }

    function setActionButtonState(btn, busy) {
        if (!btn) return;
        const label = btn.dataset.label || '✕';
        btn.disabled = !!busy;
        btn.classList.toggle('is-busy', !!busy);
        btn.textContent = busy ? '…' : label;
    }

    function patchProgressItem(url, action, btn, errorLabel) {
        // Pages can offer read-only progress even for signed-in users.
        if (monitor.hasAttribute('data-read-only')) return Promise.resolve();
        if (!url || !action || new URL(url, location.href).origin !== location.origin) return Promise.resolve();
        setActionButtonState(btn, true);

        return fetch(url, {
            method: 'PATCH',
            headers: buildApiHeaders(),
            credentials: 'same-origin',
            body: JSON.stringify({ action: action }),
        })
        .then(response => response.json().then(data => ({response, data})))
        .then(({response, data}) => {
            if (!response.ok) throw new Error(data.detail || data.error || `HTTP ${response.status}`);
            if (data.error) throw new Error(data.error);
            actionPendingRefresh = true;
            fetchProgress();
        })
        .catch(error => {
            console.error(`${errorLabel} failed:`, error);
            setActionButtonState(btn, false);
        });
    }

    function toggleDetails() {
        rememberCollapsed(!isCollapsed);
        setCollapsedState(!isCollapsed);
    }
    collapseBtn.addEventListener('click', toggleDetails);
    // A click before the deferred script ran used to leave the panel collapsed.
    collapseBtn.disabled = false;
    monitor.addEventListener('click', function(event) {
        // Only blank surfaces toggle here. Badges handle touch separately and the
        // job tree and action buttons handle their own interactions.
        if (event.target.matches('.progress-content, .tree-container, .job-tree, .idle-message, #progress-monitor')
            && collapseBtn.getClientRects().length) toggleDetails();
    });

    jobTree.addEventListener('click', function(event) {
        const plainClick = event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
        const taskToggle = event.target.closest('.task-toggle');
        const taskLink = plainClick && event.target.closest('.task-header-link');
        if (taskToggle || taskLink) {
            const id = event.target.closest('.task-item').dataset.taskId;
            const selectable = options.canSelectTask?.(id);
            if (taskLink && !selectable) return;
            event.preventDefault();
            if (taskToggle) expandedTask = expandedTask === id ? '' : id;
            if (selectable) selectJob(event.target.closest('.job-item').dataset.jobId, id, true);
            else renderTree(latestTree);
            taskToggle?.focus({preventScroll: true});
            return;
        }
        const header = event.target.closest('.job-header');
        const settings = event.target.closest('.job-settings');
        if (settings) {
            // Keep the disclosure open across progress polls for this job only.
            const id = header.closest('.job-item').dataset.jobId;
            settingsJob = settingsJob === id ? '' : id;
            settings.setAttribute('aria-expanded', String(settingsJob === id));
            return;
        }
        const title = plainClick && event.target.closest('.job-title-link');
        if (header && (title || !event.target.closest('a, button:not(.job-toggle)'))) {
            const id = header.closest('.job-item').dataset.jobId;
            const opening = title || header.querySelector('.job-toggle').getAttribute('aria-expanded') === 'false';
            const taskId = options.preferredTask?.(id);
            if (title && !taskId) return;
            event.preventDefault();
            selectJob(opening ? id : '', opening ? taskId : undefined, true);
            return;
        }
        const expansion = event.target.closest('a[data-expand-progress-tasks]');
        if (expansion && plainClick) {
            event.preventDefault();
            expandedTaskBucket = expansion.dataset.expandProgressTasks;
            expansionFocus = {
                link: expansion, bucket: expandedTaskBucket,
                visible: new Set(Array.from(expansion.closest('.job-item').querySelectorAll('.task-item[data-task-id]'), item => item.dataset.taskId)),
            };
            fetchProgress();
            return;
        }
        const button = event.target.closest('button[data-action-url]');
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        patchProgressItem(button.dataset.actionUrl, button.dataset.action, button, button.title);
    });

    // The template restores the saved geometry before paint. The initial
    // ResizeObserver notification measures all badges after layout.
    visibilityChanged();

    function resumeVisiblePolling() {
        const keepSummaryCadence = summaryViewportPause && pollMode === 'summary' && pollInterval !== null;
        clearTimeout(awayTimer);
        awayTimer = null;
        summaryViewportPause = false;
        backgroundPolling = false;
        if (keepSummaryCadence) return;
        idleTicks = 0;
        stopPolling();
        // A page waiting on its task needs prompt completion updates even
        // with details closed. Its status is one authorized primary-key lookup.
        pollDelayMs = detailsVisible() || taskPoll ? 2000 : 5000;
        startPolling();
    }

    function visibilityChanged() {
        // A visible task header must still see its own completion when
        // the expanded details are outside the viewport.
        const summary = isCollapsed || taskPoll || monitor.classList.contains('empty');
        const mode = detailsVisible() ? 'detail' : onScreen && summary && !document.hidden ? 'summary' : 'away';
        if (mode === pollMode) {
            if (document.hidden && summaryViewportPause) {
                summaryViewportPause = false;
                stopPolling();
            }
            return;
        }
        const previousMode = pollMode;
        pollMode = mode;
        if (mode === 'away') slowSince = null;
        if (mode !== 'away') {
            resumeVisiblePolling();
        } else if (!awayTimer && !backgroundPolling) {
            const scoped = taskPoll || progressEndpoint.searchParams.has(options.jobParam || 'job_id');
            // Form focus can briefly move the compact header out of view. Keep
            // its next poll due as scheduled instead of competing with the form.
            summaryViewportPause = previousMode === 'summary' && !scoped && !document.hidden && pollInterval !== null;
            if (!summaryViewportPause) stopPolling();
            awayTimer = setTimeout(() => {
                awayTimer = null;
                summaryViewportPause = false;
                stopPolling();
                backgroundPolling = true;
                pollDelayMs = 30000;
                startPolling();
            }, 5000);
        }
    }

    const viewportObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
            const visible = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0;
            if (entry.target === detailPanel) detailOnScreen = visible;
            // The idle strip has zero height. Its position still tells us
            // whether to poll for new work or back off while scrolled away.
            else onScreen = entry.isIntersecting && entry.intersectionRect.width > 0;
        }
        visibilityChanged();
    }, { threshold: [0, 0.001] });
    viewportObserver.observe(monitor);
    viewportObserver.observe(detailPanel);
    document.addEventListener('visibilitychange', visibilityChanged);
    updateRateLimitBadges();
    const durationInterval = setInterval(() => {
        if (!monitor.isConnected) {
            badgeObserver.disconnect();
            viewportObserver.disconnect();
            document.removeEventListener('visibilitychange', visibilityChanged);
            clearTimeout(awayTimer);
            stopPolling();
            clearInterval(durationInterval);
            return;
        }
        updateRateLimitBadges();
        // The collapsed monitor can go several seconds between retries.
        if (showLastPing && webBadge.classList.contains('error')) updateLastPing();
        if (detailsVisible()) updateDurationBadges();
    }, 1000);
};
if (document.currentScript.hasAttribute('data-auto-start')) window.LiveProgress();
