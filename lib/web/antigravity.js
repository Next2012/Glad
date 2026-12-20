// Antigravity owns its ACP state and controls; only presentation primitives are shared.
let antigravityMessages = [];
let antigravityPendingPermissions = [];
let antigravityState = createDefaultAntigravityState();
let antigravityRenderFrame = null;
let antigravitySettingsPending = false;
let antigravitySessionEpoch = 0;
let antigravitySettingsRequestSequence = 0;
let antigravityResumePending = false;
let antigravityPreviewRequestSequence = 0;
const antigravityDetailRequests = new Map();
const antigravityDetailFailures = new Set();
const antigravityDetailRevisions = new Map();

function createDefaultAntigravityState() {
    return { status: 'connecting', turnId: null, canAbort: false, canSteer: false,
        configOptions: [], modes: null, capabilities: {}, canCompact: false };
}
function isAntigravitySession() { return activeToolKey === 'antigravity'; }
function antigravityReadyForInput() {
    return antigravityState.status === 'idle' && !antigravityState.compacting && !antigravityState.aborting
        && !antigravityState.resuming && !antigravityResumePending && !antigravitySettingsPending;
}
function antigravityCanSteer() {
    return Boolean(antigravityState.canSteer && antigravityState.turnId)
        && !antigravityState.compacting && !antigravityState.aborting && !antigravityState.resuming && !antigravityResumePending
        && !antigravityPendingPermissions.some(item => item.status === 'pending')
        && !antigravityMessages.some(item => item.kind === 'question' && item.questionStatus === 'pending');
}
function antigravitySend(payload) {
    if (!isAntigravitySession() || currentSocket?.readyState !== WebSocket.OPEN) return false;
    currentSocket.send(JSON.stringify(payload));
    return true;
}
function antigravityJson(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value ?? '', null, 2); } catch (_) { return String(value); }
}
function initAntigravitySession(sessionId) {
    window.gladConversationPages?.activate(sessionId, 'antigravity');
    window.gladAntigravitySubagents?.reset();
    antigravitySessionEpoch += 1;
    antigravitySettingsRequestSequence += 1;
    closeCodexQuestionReply();
    activeSessionHydrated = false;
    antigravityMessages = [];
    resetAntigravityPermissions();
    antigravityPendingPermissions = [];
    antigravityState = createDefaultAntigravityState();
    antigravitySettingsPending = false;
    antigravityResumePending = false;
    antigravityDetailRequests.clear();
    antigravityDetailRevisions.clear();
    antigravityDetailFailures.clear();
    closeAntigravityActionPanels();
    document.getElementById('antigravity-chat-container').replaceChildren();
    applyAntigravityState({});
    connectAntigravitySocket(sessionId);
}
function connectAntigravitySocket(sessionId) {
    activeSessionHydrated = false;
    currentSocket = new WebSocket(sessionWebSocketUrl(sessionId));
    const socket = currentSocket;
    syncComposerSendState();
    socket.onopen = () => {
        if (currentSocket !== socket || activeSessionId !== sessionId) return;
        handleComposerSocketOpen();
    };
    socket.onclose = event => {
        if (currentSocket !== socket || activeSessionId !== sessionId) return;
        activeSessionHydrated = false;
        antigravityDetailRequests.clear();
        reconnectStructuredSession(sessionId, socket, connectAntigravitySocket);
        handleComposerSocketClose(event);
    };
    socket.onerror = () => { if (currentSocket === socket) syncComposerSendState(); };
    socket.onmessage = e => {
        if (currentSocket !== socket || activeSessionId !== sessionId) return;
        let msg;
        try { msg = JSON.parse(e.data); } catch (_) { return; }
        if (msg.type === 'send-result') handleComposerSendResult(msg);
        if (msg.type === 'antigravity-snapshot' && msg.snapshot) {
            const snapshot = window.gladConversationPages ? window.gladConversationPages.acceptSnapshot(sessionId, msg.snapshot) : msg.snapshot;
            applySessionName(sessionId, snapshot.name);
            antigravityMessages = snapshot.messages || [];
            antigravityPendingPermissions = snapshot.pendingPermissions || [];
            applyAntigravityState(snapshot.state || { status: snapshot.status || 'idle' });
            activeSessionHydrated = true;
            structuredReconnectDelay = 1000;
            syncComposerSendState();
            if (snapshot.hasUnreadCompletion) noteSessionCompletion(sessionId, snapshot.completionRevision);
        }
        if (msg.type === 'antigravity-event') {
            applyAntigravityEvent(msg.event);
            if (msg.event?.type === 'completion') noteSessionCompletion(sessionId, msg.event.revision);
        }
        if (msg.type === 'antigravity-detail-response' && msg.detail) {
            if (!antigravityDetailRequests.has(msg.requestId)) return;
            antigravityDetailRequests.delete(msg.requestId);
            const staleIds = [];
            for (const message of msg.detail.messages || []) {
                const item = antigravityMessages.find(item => item.id === message.id);
                if (!item) continue;
                const revision = Number(message.detailRevision || message.updatedAt || message.createdAt || 0);
                const currentRevision = Number(item.detailRevision || item.updatedAt || item.createdAt || 0);
                if (revision < currentRevision) { staleIds.push(item.id); continue; }
                Object.assign(item, message, { detailLoaded: true });
                antigravityDetailRevisions.set(String(message.id), revision);
            }
            if (staleIds.length) requestAntigravityDetails(staleIds);
            renderAntigravityChat();
        }
        if (msg.type === 'error') {
            if (msg.commandRejected && msg.requestType === 'antigravity-detail-request') {
                const pending = antigravityDetailRequests.get(msg.requestId);
                if (pending) {
                    antigravityDetailRequests.delete(msg.requestId);
                    for (const failedId of pending.ids || [pending.id]) {
                        if (failedId != null) antigravityDetailFailures.add(String(failedId));
                    }
                }
            }
            showAppToast(msg.message || msg.error || 'Antigravity request failed.');
        }
        if (msg.type === 'exit') showLobby();
    };
}
function hasSubstantiveAntigravityStateChange(patch) {
    if (!patch || typeof patch !== 'object') return false;
    const keys = Object.keys(patch);
    if (!keys.length) return false;
    for (const key of keys) {
        const prev = antigravityState[key];
        const next = patch[key];
        if (prev === next) continue;
        if (typeof prev === 'object' || typeof next === 'object') {
            if (JSON.stringify(prev) !== JSON.stringify(next)) return true;
        } else {
            return true;
        }
    }
    return false;
}
function renderAntigravityAttention() {
    if (!isAntigravitySession()) return;
    const pending = antigravityPendingPermissions.filter(item => item.status === 'pending');
    const questions = antigravityMessages.filter(item => item.kind === 'question' && item.questionStatus === 'pending');
    const runningSubagents = window.gladAntigravitySubagents?.getRunningCount?.() || 0;
    renderSessionAttention([
        ...(pending.length ? [`<button type="button" class="session-attention-pill approval" onclick="focusAntigravityApproval()">! ${pending.length} approval${pending.length === 1 ? '' : 's'} ↓</button>`] : []),
        ...(questions.length ? [`<button type="button" class="session-attention-pill approval" onclick="focusAntigravityQuestion()">? ${questions.length} awaiting answer ↓</button>`] : []),
        ...(runningSubagents > 0 ? [`<button type="button" class="session-attention-pill subagent" onclick="window.gladAntigravitySubagents?.openModal()"><span aria-hidden="true">↳</span>${runningSubagents} subagent${runningSubagents === 1 ? '' : 's'} running</button>`] : [])
    ]);
}
function applyAntigravityEvent(event) {
    if (window.gladConversationPages) event = window.gladConversationPages.prepareEvent(activeSessionId, event);
    if (!event) return;
    if (event.type === 'session-renamed') { applySessionName(activeSessionId, event.name); return; }
    let needsFullState = false;
    if ((event.type === 'message' || event.type === 'message-updated') && event.message) {
        const index = antigravityMessages.findIndex(item => item.id === event.message.id);
        const prevQuestionStatus = index >= 0 ? antigravityMessages[index].questionStatus : null;
        if (index < 0) antigravityMessages.push(event.message);
        else antigravityMessages[index] = { ...antigravityMessages[index], ...event.message };
        const updated = antigravityMessages.find(item => item.id === event.message.id);
        if (updated?.kind === 'question' && updated.questionStatus !== prevQuestionStatus) needsFullState = true;
        if (updated?.hasDetail && Number(updated.detailRevision || 0) > Number(antigravityDetailRevisions.get(String(updated.id)) || 0)) {
            updated.detailLoaded = false;
            const open = Array.from(document.querySelectorAll('#antigravity-chat-container details[open][data-agy-message-id]')).some(details => details.dataset.agyMessageId === String(updated.id));
            if (open) requestAntigravityDetails([updated.id]);
        }
    }
    if (event.type === 'history-reset') {
        antigravityMessages = event.messages || [];
        antigravityPendingPermissions = event.pendingPermissions || [];
        antigravityDetailRequests.clear();
        antigravityDetailRevisions.clear();
        antigravityDetailFailures.clear();
        window.gladAntigravitySubagents?.reset();
        needsFullState = true;
    }
    if ((event.type === 'permission-request' || event.type === 'permission-updated') && event.request) {
        antigravityPendingPermissions = [...antigravityPendingPermissions.filter(item => item.id !== event.request.id), event.request];
        needsFullState = true;
    }
    if (event.message?.kind === 'tool' && /subagent/i.test(event.message.name || event.message.toolName || event.message.title || '')) window.gladAntigravitySubagents?.refresh();
    if (needsFullState || hasSubstantiveAntigravityStateChange(event.state)) {
        applyAntigravityState(event.state || {});
    } else {
        renderAntigravityChat();
    }
}
function applyAntigravityState(state) {
    antigravityState = { ...antigravityState, ...state };
    window.gladAntigravitySubagents?.sync();
    if (!isAntigravitySession()) return;
    if (Object.prototype.hasOwnProperty.call(state, 'lastSpeed')) updateSessionSpeed(activeSessionId, state.lastSpeed);
    const ready = antigravityReadyForInput();
    document.getElementById('antigravity-abort-btn').disabled = !antigravityState.canAbort || Boolean(antigravityState.aborting);
    document.getElementById('antigravity-resume-btn').disabled = !ready;
    document.getElementById('antigravity-resume-btn').hidden = activeSessionHydrated
        && (antigravityState.capabilities?.resume === false || antigravityState.capabilities?.list === false);
    const compact = document.getElementById('antigravity-compact-btn');
    const compactAdvertised = (antigravityState.commands || []).some(command => String(command.name || '').replace(/^\//, '') === 'compact');
    compact.hidden = !(compactAdvertised || antigravityState.canCompact || antigravityState.compacting);
    compact.disabled = !ready || !antigravityState.canCompact || Boolean(antigravityState.compacting);
    setActionButtonLabel(compact, antigravityState.compacting ? 'Compacting' : 'Compact');
    renderAntigravitySettings();
    const bar = document.getElementById('antigravity-state-bar');
    const statusLabel = antigravityState.aborting || antigravityState.status === 'stopping' ? 'Stopping…'
        : antigravityState.compacting ? 'Compacting context…'
            : antigravityResumePending || antigravityState.resuming || antigravityState.status === 'resuming' ? 'Restoring conversation…'
                : antigravityState.status === 'connecting' ? 'Connecting…' : '';
    bar.hidden = !statusLabel;
    bar.innerHTML = statusLabel ? `<span class="claude-state-pill">${escapeHtml(statusLabel)}</span>` : '';
    renderAntigravityAttention();
    syncComposerSendState();
    renderAntigravityChat();
    updateTerminalControlsHeight();
}
function antigravityConfigOptions() {
    const options = Array.isArray(antigravityState.configOptions) ? antigravityState.configOptions : [];
    const result = options.filter(option => option && option.id);
    const modes = antigravityState.modes;
    if (modes?.availableModes?.length && !result.some(option => option.category === 'mode' || option.id === 'mode')) {
        result.push({ id: 'mode', name: 'Mode', currentValue: modes.currentModeId || antigravityState.mode,
            options: modes.availableModes.map(mode => ({ value: mode.id, name: mode.name || mode.id })) });
    }
    return result;
}
function antigravityOptionValues(option) {
    return (option.options || []).flatMap(item => Array.isArray(item.options) ? item.options : [item]);
}
function renderAntigravitySettings() {
    const host = document.getElementById('antigravity-config-controls');
    const options = antigravityConfigOptions().filter(option => antigravityOptionValues(option).length);
    const mode = options.find(option => option.category === 'mode' || option.id === 'mode');
    const settings = options.filter(option => option !== mode);
    // Reuse controls and option buttons so streamed state updates preserve focus.
    for (const section of Array.from(host.children)) {
        if (!settings.some(option => String(option.id) === section.querySelector('select')?.dataset.agyConfig)) section.remove();
    }
    settings.forEach((option, index) => {
        let select = Array.from(host.querySelectorAll('select')).find(item => item.dataset.agyConfig === String(option.id));
        if (!select) {
            const section = document.createElement('section');
            section.className = 'antigravity-config-control';
            section.innerHTML = '<div class="antigravity-picker-title"></div><select hidden></select><div class="antigravity-picker-options" role="group"></div>';
            select = section.querySelector('select');
            select.dataset.agyConfig = String(option.id);
            host.insertBefore(section, host.children[index] || null);
        }
        select.previousElementSibling.textContent = option.name || option.category || option.id;
        syncAntigravityConfigSelect(select, option);
        const choices = select.nextElementSibling;
        choices.setAttribute('aria-label', select.getAttribute('aria-label'));
        const values = antigravityOptionValues(option);
        const signature = JSON.stringify(values);
        if (choices.dataset.optionsSignature !== signature) {
            choices.innerHTML = values.map(value => `<button type="button" class="antigravity-picker-option" data-agy-config-choice="${escapeHtml(option.id)}" data-agy-value="${escapeHtml(value.value ?? value.id)}" aria-pressed="false"><span class="antigravity-picker-option-copy"><strong>${escapeHtml(value.name || value.label || value.value || value.id)}</strong>${value.description ? `<small>${escapeHtml(value.description)}</small>` : ''}</span><svg class="antigravity-picker-check" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m5 10 3 3 7-7"/></svg></button>`).join('');
            choices.dataset.optionsSignature = signature;
        }
        for (const button of choices.children) {
            const selected = button.dataset.agyValue === select.value;
            button.classList.toggle('selected', selected);
            button.setAttribute('aria-pressed', String(selected));
            button.disabled = select.disabled;
        }
    });
    renderAntigravityPermissionsSummary();
    document.getElementById('antigravity-model-btn').disabled = !settings.length;
    if (!settings.length && !document.getElementById('antigravity-model-panel').hidden) closeAntigravityActionPanels();
}
function syncAntigravityConfigSelect(select, option) {
    select.dataset.agyConfig = String(option.id);
    select.setAttribute('aria-label', `Antigravity ${option.name || option.category || option.id}`);
    const values = antigravityOptionValues(option);
    const signature = JSON.stringify(values);
    if (select.dataset.optionsSignature !== signature) {
        select.innerHTML = values.map(value => `<option value="${escapeHtml(value.value ?? value.id)}">${escapeHtml(value.name || value.label || value.value || value.id)}</option>`).join('');
        select.dataset.optionsSignature = signature;
    }
    const current = String(option.currentValue ?? '');
    if (select.value !== current) select.value = current;
    select.disabled = !antigravityReadyForInput();
}
function closeAntigravityActionPanels() {
    antigravityPreviewRequestSequence += 1;
    for (const name of ['model', 'resume', 'command', 'permissions']) {
        document.getElementById(`antigravity-${name}-panel`).hidden = true;
        const trigger = document.getElementById(name === 'permissions' ? 'antigravity-mode-control' : `antigravity-${name === 'command' ? 'commands' : name}-btn`);
        trigger?.setAttribute('aria-expanded', 'false');
        trigger?.classList.remove('active');
    }
    updateTerminalControlsHeight();
}
function toggleAntigravityModelPanel() {
    const panel = document.getElementById('antigravity-model-panel');
    const open = panel.hidden;
    closeAntigravityActionPanels();
    panel.hidden = !open;
    const trigger = document.getElementById('antigravity-model-btn');
    trigger.setAttribute('aria-expanded', String(open));
    trigger.classList.toggle('active', open);
    updateTerminalControlsHeight();
}
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !isAntigravitySession()) return;
    const name = ['model', 'resume', 'command', 'permissions'].find(name => !document.getElementById(`antigravity-${name}-panel`).hidden);
    if (!name) return;
    event.preventDefault();
    closeAntigravityActionPanels();
    document.getElementById(name === 'permissions' ? 'antigravity-mode-control' : `antigravity-${name === 'command' ? 'commands' : name}-btn`)?.focus({ preventScroll: true });
});
document.addEventListener('click', event => {
    const button = event.target.closest('[data-agy-config-choice]');
    if (!button || button.disabled || !isAntigravitySession()) return;
    const select = button.closest('.antigravity-config-control')?.querySelector('select');
    if (!select || select.disabled || select.value === button.dataset.agyValue) return;
    select.value = button.dataset.agyValue;
    select.dispatchEvent(new Event('change', { bubbles: true }));
});
async function antigravityRequest(path, options = {}, sessionId = activeSessionId) {
    const response = await fetchWithTimeout(`/api/sessions/${encodeURIComponent(sessionId)}/antigravity-${path}`, options, 35000);
    const data = await response.json();
    if (!response.ok || data.success === false) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
}
async function updateAntigravitySetting(id, value) {
    if (!antigravityReadyForInput()) return;
    const sessionId = activeSessionId;
    const sessionEpoch = antigravitySessionEpoch;
    const requestSequence = ++antigravitySettingsRequestSequence;
    const isCurrent = () => isAntigravitySession() && sessionId === activeSessionId
        && sessionEpoch === antigravitySessionEpoch && requestSequence === antigravitySettingsRequestSequence;
    const focused = document.activeElement;
    const restoreFocus = (focused?.dataset.agyConfig || focused?.dataset.agyConfigChoice) === String(id);
    antigravitySettingsPending = true;
    applyAntigravityState({});
    try {
        const data = await antigravityRequest('settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [id]: value }) }, sessionId);
        if (isCurrent() && data.state) applyAntigravityState(data.state);
        return true;
    } catch (error) { if (isCurrent()) showAppToast(error.message); return false; }
    finally {
        if (isCurrent()) {
            antigravitySettingsPending = false;
            applyAntigravityState({});
            if (restoreFocus && focused.isConnected && !focused.disabled
                && (document.activeElement === document.body || document.activeElement === focused)) focused.focus({ preventScroll: true });
        }
    }
}
function abortAntigravitySession() {
    if (antigravityState.canAbort && antigravitySend({ type: 'antigravity-abort', expectedTurnId: antigravityState.turnId })) applyAntigravityState({ status: 'stopping', canSteer: false, canAbort: false });
}
function requestAntigravityStatus() { antigravitySend({ type: 'antigravity-status' }); }
async function compactAntigravityContext() {
    if (!antigravityReadyForInput() || !antigravityState.canCompact) return;
    const sessionId = activeSessionId;
    document.getElementById('antigravity-compact-btn').disabled = true;
    try { await antigravityRequest('compact', { method: 'POST' }, sessionId); }
    catch (error) { if (sessionId === activeSessionId) showAppToast(error.message); }
    finally { if (sessionId === activeSessionId) applyAntigravityState({}); }
}
function respondAntigravityPermission(id, optionId) {
    const request = antigravityPendingPermissions.find(item => String(item.id) === String(id) && item.status === 'pending');
    if (!request || !(request.options || []).some(option => String(option.optionId ?? option.id) === String(optionId))) return;
    antigravitySend({ type: 'antigravity-permission', id, optionId });
}
function focusAntigravityApproval(id) {
    id = id || antigravityPendingPermissions.find(item => item.status === 'pending')?.id;
    if (!id) return;
    const host = document.getElementById('antigravity-chat-container');
    const target = Array.from(host.querySelectorAll('[data-agy-permission]')).find(item => !id || item.dataset.agyPermission === String(id));
    if (target) {
        for (let ancestor = target; ancestor && ancestor !== host; ancestor = ancestor.parentElement) {
            if (ancestor instanceof HTMLDetailsElement) { ancestor.open = true; rememberAntigravityDisclosure(ancestor, true); }
        }
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        target.querySelector('button')?.focus({ preventScroll: true });
    }
}
function focusAntigravityQuestion() {
    const target = document.querySelector('#antigravity-chat-container [data-agy-question-status="pending"]');
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target?.querySelector('textarea, input, button[data-agy-question-option], button')?.focus({ preventScroll: true });
}
function antigravityContext(state) {
    if (state.context?.remainingTokens !== undefined) return state.context;
    if (Number(state.context?.maxTokens) > 0 && state.context.usedTokens !== undefined) {
        return { ...state.context, remainingTokens: Math.max(0, Number(state.context.maxTokens) - Number(state.context.usedTokens)) };
    }
    const usage = state.usage || {};
    if (Number(usage.size) > 0 && Number.isFinite(Number(usage.used))) {
        return { contextWindow: Number(usage.size), remainingTokens: Math.max(0, Number(usage.size) - Number(usage.used)) };
    }
    return usage;
}
function renderAntigravityStatus(item) {
    const data = item.statusData || {};
    const context = item.context || antigravityContext({ usage: data.context });
    const quota = data.quota;
    const groups = Array.isArray(quota?.groups) ? quota.groups : [];
    const quotaHtml = groups.map(group => `<section class="antigravity-quota-group"><h3>${escapeHtml(group.name || 'Usage')}</h3><div class="antigravity-quota-grid">${(group.buckets || []).map(bucket => {
        const remaining = Number(bucket.remaining_fraction);
        const available = !bucket.disabled && bucket.remaining_fraction != null && Number.isFinite(remaining);
        const percent = available ? Math.max(0, Math.min(100, Math.round(remaining * 100))) : 0;
        const label = bucket.disabled ? 'Unavailable' : bucket.remaining_fraction == null || !Number.isFinite(remaining)
            ? 'Usage unavailable' : `${percent}% remaining`;
        const reset = bucket.reset_time ? new Date(bucket.reset_time) : null;
        const name = bucket.name || bucket.window || 'Quota';
        return `<div class="antigravity-quota-row${available ? '' : ' unavailable'}"><div class="antigravity-quota-label"><span>${escapeHtml(name)}</span><strong>${escapeHtml(label)}</strong></div><div class="antigravity-quota-track"${available ? ` role="progressbar" aria-label="${escapeHtml(name)} remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"` : ' aria-hidden="true"'}><span style="width:${percent}%"></span></div>${reset && Number.isFinite(reset.getTime()) ? `<small>Resets <time datetime="${reset.toISOString()}">${escapeHtml(reset.toLocaleString())}</time></small>` : ''}</div>`;
    }).join('') || '<p class="antigravity-status-empty">Usage unavailable</p>'}</div></section>`).join('');
    const contextHtml = renderAgentContextMeter(context);
    return `<details class="codex-status-card antigravity-status" data-agy-key="status-${escapeHtml(item.id)}" open><summary class="antigravity-status-summary"><span class="antigravity-status-icon"><svg class="action-icon" aria-hidden="true"><use href="#icon-usage"></use></svg></span><span class="antigravity-status-heading"><strong>${escapeHtml(item.title || 'Antigravity status')}</strong><small>Usage &amp; context</small></span><span class="antigravity-status-chevron" aria-hidden="true"></span></summary><div class="antigravity-status-body"><section class="antigravity-status-context"><h3>Context</h3>${contextHtml || '<p class="antigravity-status-empty">Available after the first usage update</p>'}</section>${quotaHtml || `<p class="antigravity-status-empty">${escapeHtml(quota?.error || 'Quota information is unavailable.')}</p>`}</div></details>`;
}
function renderAntigravityDiff(text) {
    return `<div class="codex-diff">${String(text || '').split('\n').map(line => {
        const cls = line.startsWith('@@') ? 'hunk'
            : (line.startsWith('+++') || line.startsWith('---')) ? 'meta'
                : line.startsWith('+') ? 'add'
                    : line.startsWith('-') ? 'del' : '';
        return `<div class="codex-diff-line${cls ? ` ${cls}` : ''}">${escapeHtml(line || ' ')}</div>`;
    }).join('')}</div>`;
}
function antigravityHasMeaningfulValue(value) {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
}
function antigravityFirstValue(...values) {
    for (const value of values) {
        if (antigravityHasMeaningfulValue(value)) return value;
    }
    return undefined;
}
function antigravityToolCommandPreview(item) {
    if (typeof item.command === 'string' && item.command.trim()) return item.command.trim();
    const inp = item.input || item.rawInput;
    if (inp && typeof inp === 'object') {
        const candidate = inp.CommandLine || inp.command || inp.cmd || inp.AbsolutePath || inp.TargetFile || inp.path || inp.Path || inp.SearchPath || inp.Query || inp.query || inp.Url || inp.url || '';
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return '';
}
function formatAntigravityDuration(ms) {
    const num = Number(ms);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num < 1000) return `${Math.round(num)}ms`;
    const seconds = num / 1000;
    if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    const mins = Math.floor(seconds / 60);
    const rem = Math.round(seconds % 60);
    return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
function isAntigravityDetailInFlight(id) {
    const target = String(id);
    const now = Date.now();
    for (const pending of antigravityDetailRequests.values()) {
        if (pending.until > now && (pending.ids ? pending.ids.includes(target) : String(pending.id) === target)) return true;
    }
    return false;
}
function buildAntigravitySyntheticDiff(change) {
    const oldStr = String(change.oldText ?? change.oldContent ?? '');
    const newStr = String(change.newText ?? change.newContent ?? '');
    const lines = [];
    if (oldStr.length > 0) lines.push(...oldStr.split('\n').map(line => '-' + line));
    if (newStr.length > 0) lines.push(...newStr.split('\n').map(line => '+' + line));
    return lines.join('\n');
}
// Disclosure choices belong to the local view, not the native conversation state.
const antigravityDisclosureChoices = new Map();
function antigravityDisclosureKey(details) {
    return details.dataset.agyKey || details.dataset.agyPermission || details.dataset.codexKey || '';
}
function antigravityDisclosureChoiceKey(details) {
    return `${activeSessionId || ''}:${antigravityState.nativeConversationId || antigravityState.antigravitySessionId || ''}:${antigravityDisclosureKey(details)}`;
}
function rememberAntigravityDisclosure(details, open) {
    if (!antigravityDisclosureKey(details)) return;
    antigravityDisclosureChoices.set(antigravityDisclosureChoiceKey(details), open);
    if (antigravityDisclosureChoices.size > 2000) antigravityDisclosureChoices.delete(antigravityDisclosureChoices.keys().next().value);
}
function renderAntigravityInlinePermission(request, interactive) {
    const pending = request.status === 'pending';
    const result = { approved: 'Approved', approved_for_session: 'Allowed for session', denied: 'Denied', abort: 'Stopped', cancelled: 'Cancelled' };
    const label = pending ? 'Approval required' : result[request.status] || request.decision || request.status || 'Resolved';
    const detail = request.reason || antigravityJson(request.input || '');
    const actions = pending ? `<div class="claude-permission-actions">${(request.options || []).map(option => `<button type="button" class="small-btn${String(option.kind || '').startsWith('reject') ? ' danger' : ' primary'}" data-agy-permission-option="${escapeHtml(option.optionId ?? option.id)}"${interactive ? '' : ' disabled'}>${escapeHtml(option.name || option.label || option.optionId || option.id)}</button>`).join('')}</div>` : `<div class="codex-permission-result">${escapeHtml(label)}</div>`;
    return `<details class="codex-inline-permission antigravity-permission${pending ? '' : ' antigravity-permission-resolved'}" data-agy-key="permission-${escapeHtml(request.id)}" data-agy-permission="${escapeHtml(request.id)}" data-agy-permission-state="${escapeHtml(request.status || '')}"${pending ? ' open' : ''}><summary class="codex-inline-permission-summary"><strong title="${escapeHtml(request.title || request.toolName || 'Tool permission')}">${escapeHtml(request.title || request.toolName || 'Tool permission')}</strong><span class="codex-permission-summary-state">${escapeHtml(label)}</span></summary><div class="codex-inline-permission-body">${detail ? `<pre class="codex-tool-code">${escapeHtml(detail)}</pre>` : ''}${request.actor ? `<div class="codex-permission-result">${escapeHtml(request.actor)}</div>` : ''}${actions}</div></details>`;
}
function renderAntigravityTool(item, interactive = true, permissions = []) {
    const inputValue = antigravityFirstValue(item.input, item.rawInput);
    const outputValue = antigravityFirstValue(item.result, item.output, item.rawOutput, item.text);
    const nativeDiffs = (Array.isArray(item.content) ? item.content : []).filter(content => content.type === 'diff');
    const changes = item.changes || item.input?.changes || nativeDiffs;
    const entries = Array.isArray(changes) ? changes.map(change => [change.path || 'File', change]) : Object.entries(changes || {});
    const content = entries.map(([path, change]) => `<details class="codex-patch-file" data-agy-key="diff-${escapeHtml(item.id)}-${escapeHtml(path)}"><summary><span class="path">${escapeHtml(path)}</span></summary>${renderAntigravityDiff(change.diff || change.unified_diff || buildAntigravitySyntheticDiff(change))}</details>`).join('');
    const pending = permissions.some(request => request.status === 'pending');
    const status = item.toolStatus || item.status || 'running';
    const isRunning = ['running', 'in_progress', 'pending'].includes(status);
    const title = item.title || item.name || item.toolName || 'Tool';
    const command = antigravityToolCommandPreview(item);
    const durationMs = Number(item.durationMs) || (Number(item.completedAtMs) > Number(item.createdAt) ? Number(item.completedAtMs) - Number(item.createdAt) : 0);
    const duration = formatAntigravityDuration(durationMs);
    const showDetailBtn = item.hasDetail && !item.detailLoaded && !isAntigravityDetailInFlight(item.id);
    return `<details class="codex-tool antigravity-tool${['failed', 'denied'].includes(status) || item.error ? ' error' : ''}" data-agy-key="tool-${escapeHtml(item.id)}" data-agy-message-id="${escapeHtml(item.id)}"${pending ? ' open' : ''}><summary class="codex-tool-header"><span class="codex-tool-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span><span class="codex-tool-command" title="${escapeHtml(command)}">${escapeHtml(command && command !== title ? command : '')}</span>${duration ? `<span class="codex-tool-duration">${escapeHtml(duration)}</span>` : ''}<span class="codex-tool-state${isRunning ? ' running' : ''}">${escapeHtml(status === 'completed' ? '' : status)}</span></summary><div class="codex-tool-body">${inputValue !== undefined ? `<div class="claude-tool-section-title">Input</div><pre class="codex-tool-code">${escapeHtml(antigravityJson(inputValue))}</pre>` : ''}${content}${outputValue !== undefined ? `<div class="claude-tool-section-title">Output</div><pre class="codex-tool-code">${escapeHtml(antigravityJson(outputValue))}</pre>` : ''}${showDetailBtn ? `<button class="small-btn" data-agy-detail="${escapeHtml(item.id)}"${interactive ? '' : ' disabled'}>Load details</button>` : ''}</div>${permissions.map(request => renderAntigravityInlinePermission(request, interactive)).join('')}</details>`;
}
const antigravityQuestionDrafts = new Map();
const antigravityQuestionPending = new Set();

function antigravityQuestionDraftKey(id) {
    return `${activeSessionId || ''}:${id}`;
}
function antigravityQuestionKey(question, index) {
    return String(question?.id || question?.key || index);
}
function antigravityIsMultiSelect(question) {
    return Boolean(question?.multiSelect || question?.type === 'array');
}
function antigravityQuestionChoices(question) {
    if (!question) return [];
    if (Array.isArray(question.options) && question.options.length > 0) {
        return question.options.map(choice => {
            if (choice && typeof choice === 'object') {
                const value = choice.value ?? choice.label ?? choice.name ?? choice.id ?? '';
                const label = choice.label ?? choice.name ?? String(value);
                return { value, label: String(label), description: String(choice.description || '') };
            }
            return { value: choice, label: String(choice ?? ''), description: '' };
        });
    }
    if (question.type === 'boolean') {
        return [
            { value: true, label: 'Yes', description: '' },
            { value: false, label: 'No', description: '' }
        ];
    }
    return [];
}
function antigravityIsCompanionOther(prev, next) {
    if (!prev || !next) return false;
    const prevIsChoice = antigravityQuestionChoices(prev).length > 0 || antigravityIsMultiSelect(prev);
    if (!prevIsChoice) return false;
    if (antigravityQuestionChoices(next).length > 0 || antigravityIsMultiSelect(next)) return false;
    if (next.type && next.type !== 'string') return false;
    const prevId = String(prev.id || prev.key || '');
    const nextId = String(next.id || next.key || '');
    if (prevId && (nextId === `${prevId}_other` || nextId === `${prevId}Other` || nextId === `${prevId}-other`)) {
        return true;
    }
    const nextLabel = String(next.title || next.question || next.label || '');
    return /^other\b/i.test(nextLabel);
}
function antigravityGroupQuestions(questions = []) {
    const groups = [];
    for (let i = 0; i < questions.length; i++) {
        const primary = questions[i];
        const next = questions[i + 1];
        if (next && antigravityIsCompanionOther(primary, next)) {
            groups.push({ primary, primaryIndex: i, other: next, otherIndex: i + 1 });
            i++;
        } else {
            groups.push({ primary, primaryIndex: i, other: null, otherIndex: -1 });
        }
    }
    return groups;
}
function antigravityQuestionDraft(item, create = true) {
    const key = antigravityQuestionDraftKey(item.id);
    if (item.questionStatus !== 'pending') {
        antigravityQuestionDrafts.delete(key);
        return null;
    }
    if (!antigravityQuestionDrafts.has(key)) {
        if (!create) return null;
        const values = {};
        (item.questions || []).forEach((q, idx) => {
            const qKey = antigravityQuestionKey(q, idx);
            const hasAnswer = item.answers && Object.prototype.hasOwnProperty.call(item.answers, qKey);
            const raw = hasAnswer ? item.answers[qKey] : q.default;
            if (antigravityIsMultiSelect(q)) {
                values[qKey] = Array.isArray(raw) ? raw.map(v => String(v)) : [];
            } else if (q.type === 'boolean') {
                if (raw === true || raw === 'true') values[qKey] = true;
                else if (raw === false || raw === 'false') values[qKey] = false;
                else values[qKey] = undefined;
            } else {
                values[qKey] = raw !== undefined && raw !== null ? String(raw) : '';
            }
        });
        antigravityQuestionDrafts.set(key, { values, pending: false, error: '' });
    }
    return antigravityQuestionDrafts.get(key);
}
function renderAntigravityOptionLabel(label) {
    const text = String(label || '');
    const match = text.match(/^(.*?)\s*\(Recommended\)\s*$/i);
    if (!match) return `<strong>${escapeHtml(text)}</strong>`;
    const base = match[1].trim();
    return `${base ? `<strong>${escapeHtml(base)}</strong>` : ''}<span class="agy-question-recommended">Recommended</span>`;
}
function antigravityFormatChoiceValue(question, value) {
    if (value === undefined || value === null || value === '') return '';
    const choices = antigravityQuestionChoices(question);
    if (question.type === 'boolean') {
        if (value === true || value === 'true') return 'Yes';
        if (value === false || value === 'false') return 'No';
    }
    const match = choices.find(choice => String(choice.value) === String(value));
    return match ? match.label : String(value);
}
function renderAntigravityQuestionGroup(item, group, groupIndex, draft, editable) {
    const { primary, primaryIndex, other, otherIndex } = group;
    const key = antigravityQuestionKey(primary, primaryIndex);
    const prompt = primary.question || primary.title || primary.header || primary.label || key;
    const description = primary.description && primary.description.trim() !== String(prompt).trim() ? primary.description.trim() : '';
    const choices = antigravityQuestionChoices(primary);
    const multi = antigravityIsMultiSelect(primary);
    const value = draft ? draft.values[key] : (item.answers?.[key] ?? primary.default ?? (multi ? [] : ''));
    const disabled = !editable || Boolean(draft?.pending);
    const tags = [
        ...(primary.required ? ['<span class="agy-question-tag required">Required</span>'] : []),
        ...(multi ? ['<span class="agy-question-tag">Multi-select</span>'] : [])
    ].join('');

    let controlHtml = '';
    if (choices.length > 0) {
        const selectedSet = multi
            ? new Set((Array.isArray(value) ? value : []).map(v => String(v)))
            : new Set(value !== undefined && value !== null && value !== '' ? [String(value)] : []);
        controlHtml = `<div class="agy-question-options" role="group" aria-label="${escapeHtml(prompt)}">${choices.map(choice => {
            const valStr = String(choice.value);
            const selected = selectedSet.has(valStr);
            return `<button type="button" class="agy-question-option ${multi ? 'multi' : 'single'}${selected ? ' selected' : ''}" data-agy-question-option="${escapeHtml(valStr)}" data-agy-question-field="${escapeHtml(key)}" aria-pressed="${selected ? 'true' : 'false'}"${disabled ? ' disabled' : ''}>
                <span class="agy-question-indicator ${multi ? 'checkbox' : 'radio'}" aria-hidden="true"></span>
                <span class="agy-question-option-body">
                    <span class="agy-question-option-title">${renderAntigravityOptionLabel(choice.label)}</span>
                    ${choice.description ? `<small class="agy-question-option-desc">${escapeHtml(choice.description)}</small>` : ''}
                </span>
            </button>`;
        }).join('')}</div>`;
    } else if (['integer', 'number'].includes(primary.type)) {
        const numVal = value !== undefined && value !== null ? String(value) : '';
        const minAttr = primary.minimum != null ? ` min="${escapeHtml(primary.minimum)}"` : '';
        const maxAttr = primary.maximum != null ? ` max="${escapeHtml(primary.maximum)}"` : '';
        controlHtml = `<input type="number" class="agy-question-number" name="${escapeHtml(key)}" data-agy-question-field="${escapeHtml(key)}" step="${primary.type === 'integer' ? '1' : 'any'}"${minAttr}${maxAttr} aria-label="${escapeHtml(prompt)}" value="${escapeHtml(numVal)}"${disabled ? ' disabled' : ''}>`;
    } else {
        const textVal = value !== undefined && value !== null ? String(value) : '';
        controlHtml = `<textarea class="agy-question-textarea" name="${escapeHtml(key)}" data-agy-question-field="${escapeHtml(key)}" rows="2" placeholder="Type your answer…" aria-label="${escapeHtml(prompt)}"${disabled ? ' disabled' : ''}>${escapeHtml(textVal)}</textarea>`;
    }

    let otherHtml = '';
    if (other) {
        const otherKey = antigravityQuestionKey(other, otherIndex);
        const otherLabel = other.question || other.title || other.label || 'Other answer';
        const otherVal = draft ? String(draft.values[otherKey] ?? '') : String(item.answers?.[otherKey] ?? other.default ?? '');
        otherHtml = `<div class="agy-question-other-wrap"><input type="text" class="agy-question-other-input" name="${escapeHtml(otherKey)}" data-agy-question-field="${escapeHtml(otherKey)}" data-agy-other-for="${escapeHtml(key)}" aria-label="${escapeHtml(otherLabel)}" placeholder="Other answer (optional)" value="${escapeHtml(otherVal)}"${disabled ? ' disabled' : ''}></div>`;
    }

    return `<div class="agy-question-group" data-agy-question-group="${escapeHtml(key)}">
        <div class="agy-question-group-head">
            <span class="agy-question-num" aria-hidden="true">${groupIndex + 1}</span>
            <span class="agy-question-prompt">${escapeHtml(prompt)}</span>
            ${tags ? `<span class="agy-question-tags">${tags}</span>` : ''}
        </div>
        ${description ? `<p class="agy-question-desc">${escapeHtml(description)}</p>` : ''}
        ${controlHtml}
        ${otherHtml}
    </div>`;
}
function renderAntigravityQuestionSummary(item, groups) {
    const status = String(item.questionStatus || 'answered').toLowerCase();
    const isCancelled = status === 'cancelled' || status === 'canceled';
    const answers = item.answers || {};
    const hasAnyAnswer = Object.keys(answers).some(k => antigravityHasMeaningfulValue(answers[k]));
    if (isCancelled && !hasAnyAnswer) {
        return '<div class="agy-question-summary-empty">Question was cancelled.</div>';
    }
    const rows = groups.map((group, groupIndex) => {
        const { primary, primaryIndex, other, otherIndex } = group;
        const key = antigravityQuestionKey(primary, primaryIndex);
        const prompt = primary.question || primary.title || primary.header || primary.label || key;
        const primaryRaw = answers[key];
        const otherKey = other ? antigravityQuestionKey(other, otherIndex) : '';
        const otherRaw = otherKey ? String(answers[otherKey] ?? '').trim() : '';

        const pieces = [];
        if (Array.isArray(primaryRaw)) {
            const labels = primaryRaw.map(v => antigravityFormatChoiceValue(primary, v)).filter(Boolean);
            for (const label of labels) pieces.push(`<span class="agy-question-answer-chip">${escapeHtml(label)}</span>`);
        } else if (primaryRaw !== undefined && primaryRaw !== null && String(primaryRaw) !== '') {
            pieces.push(`<span class="agy-question-answer-chip">${escapeHtml(antigravityFormatChoiceValue(primary, primaryRaw))}</span>`);
        }
        if (otherRaw) {
            pieces.push(`<span class="agy-question-answer-chip other">${pieces.length ? `Other: ${escapeHtml(otherRaw)}` : escapeHtml(otherRaw)}</span>`);
        }
        const answerHtml = pieces.length ? pieces.join('') : '<span class="agy-question-skipped">Skipped</span>';
        return `<div class="agy-question-summary-row"><dt><span class="agy-question-num" aria-hidden="true">${groupIndex + 1}</span><span>${escapeHtml(prompt)}</span></dt><dd>${answerHtml}</dd></div>`;
    }).join('');
    return `<dl class="agy-question-summary">${rows}</dl>`;
}
function renderAntigravityQuestion(item, interactive) {
    const pending = item.questionStatus === 'pending';
    const draft = interactive ? antigravityQuestionDraft(item, pending) : null;
    const groups = antigravityGroupQuestions(item.questions || []);
    const statusRaw = String(item.questionStatus || 'answered').toLowerCase();
    const statusLabel = pending ? 'Waiting for your answer'
        : (statusRaw === 'cancelled' || statusRaw === 'canceled') ? 'Cancelled'
            : 'Answered';
    const statusClass = pending ? 'pending' : (statusRaw === 'cancelled' || statusRaw === 'canceled') ? 'cancelled' : 'answered';
    const countLabel = groups.length ? `${groups.length} ${groups.length === 1 ? 'question' : 'questions'}` : '';
    const title = item.title || item.text || 'Antigravity question';
    const header = `<div class="agy-question-header">
        <div class="agy-question-header-top">
            <span class="agy-question-status-pill ${statusClass}" role="status">${escapeHtml(statusLabel)}</span>
            ${countLabel ? `<span class="agy-question-count">${escapeHtml(countLabel)}</span>` : ''}
        </div>
        <strong class="agy-question-title">${escapeHtml(title)}</strong>
    </div>`;

    if (!pending) {
        return `<div class="claude-tool claude-tool-card antigravity-question settled" data-agy-question="${escapeHtml(item.id)}" data-agy-question-status="${escapeHtml(item.questionStatus || 'answered')}">${header}${renderAntigravityQuestionSummary(item, groups)}</div>`;
    }

    const disabled = !interactive || Boolean(draft?.pending);
    const body = groups.map((group, idx) => renderAntigravityQuestionGroup(item, group, idx, draft, interactive)).join('');
    const errorHtml = `<div class="agy-question-error" role="alert">${escapeHtml(draft?.error || '')}</div>`;
    const actions = `<div class="agy-question-actions">
        <div class="claude-permission-actions">
            <button type="submit" class="small-btn primary"${disabled ? ' disabled' : ''}>${draft?.pending ? 'Sending answer…' : 'Submit answer'}</button>
            <button type="button" class="small-btn" data-agy-question-cancel${disabled ? ' disabled' : ''}>Cancel question</button>
        </div>
        <span class="agy-question-shortcut" aria-hidden="true">⌘/Ctrl+Enter to submit</span>
    </div>`;
    return `<form class="claude-tool claude-tool-card antigravity-question pending" data-agy-question="${escapeHtml(item.id)}" data-agy-question-status="pending" novalidate>${header}<div class="agy-question-body">${body}</div>${errorHtml}${actions}</form>`;
}
function antigravityResolveChoiceValue(question, rawStr) {
    if (question.type === 'boolean') return rawStr === 'true';
    const match = antigravityQuestionChoices(question).find(choice => String(choice.value) === String(rawStr));
    return match ? match.value : rawStr;
}
function handleAntigravityQuestionOptionClick(button) {
    const form = button.closest('[data-agy-question]');
    if (!form) return;
    const item = antigravityMessages.find(msg => String(msg.id) === String(form.dataset.agyQuestion));
    if (!item || item.questionStatus !== 'pending') return;
    const draft = antigravityQuestionDraft(item, true);
    if (!draft || draft.pending) return;

    const fieldKey = button.dataset.agyQuestionField;
    const rawValue = button.dataset.agyQuestionOption;
    const groups = antigravityGroupQuestions(item.questions || []);
    const group = groups.find(g => antigravityQuestionKey(g.primary, g.primaryIndex) === fieldKey);
    if (!group) return;

    const { primary, other, otherIndex } = group;
    const multi = antigravityIsMultiSelect(primary);
    draft.error = '';

    if (multi) {
        const list = Array.isArray(draft.values[fieldKey]) ? [...draft.values[fieldKey]] : [];
        const existingIdx = list.findIndex(v => String(v) === String(rawValue));
        if (existingIdx >= 0) list.splice(existingIdx, 1);
        else list.push(String(rawValue));
        draft.values[fieldKey] = list;
    } else {
        draft.values[fieldKey] = antigravityResolveChoiceValue(primary, rawValue);
        if (other) {
            const otherKey = antigravityQuestionKey(other, otherIndex);
            draft.values[otherKey] = '';
            const otherInput = form.querySelector(`[data-agy-question-field="${CSS.escape(otherKey)}"]`);
            if (otherInput) otherInput.value = '';
        }
    }

    // Sync option buttons & error inline immediately so click feedback is instant.
    const selectedSet = multi
        ? new Set((draft.values[fieldKey] || []).map(v => String(v)))
        : new Set(draft.values[fieldKey] !== undefined && draft.values[fieldKey] !== '' ? [String(draft.values[fieldKey])] : []);
    form.querySelectorAll(`[data-agy-question-option][data-agy-question-field="${CSS.escape(fieldKey)}"]`).forEach(optBtn => {
        const active = selectedSet.has(String(optBtn.dataset.agyQuestionOption));
        optBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        optBtn.classList.toggle('selected', active);
    });
    const errorEl = form.querySelector('.agy-question-error');
    if (errorEl) errorEl.textContent = '';
}
function handleAntigravityQuestionFieldInput(target) {
    const form = target.closest('[data-agy-question]');
    if (!form) return;
    const item = antigravityMessages.find(msg => String(msg.id) === String(form.dataset.agyQuestion));
    if (!item || item.questionStatus !== 'pending') return;
    const draft = antigravityQuestionDraft(item, true);
    if (!draft || draft.pending) return;

    const fieldKey = target.dataset.agyQuestionField || target.name;
    if (!fieldKey) return;
    draft.values[fieldKey] = target.value;
    draft.error = '';

    const otherFor = target.dataset.agyOtherFor;
    if (otherFor && target.value.trim().length > 0) {
        const groups = antigravityGroupQuestions(item.questions || []);
        const group = groups.find(g => antigravityQuestionKey(g.primary, g.primaryIndex) === otherFor);
        if (group && !antigravityIsMultiSelect(group.primary)) {
            draft.values[otherFor] = group.primary.type === 'boolean' ? undefined : '';
            form.querySelectorAll(`[data-agy-question-option][data-agy-question-field="${CSS.escape(otherFor)}"]`).forEach(optBtn => {
                optBtn.setAttribute('aria-pressed', 'false');
                optBtn.classList.remove('selected');
            });
        }
    }
    const errorEl = form.querySelector('.agy-question-error');
    if (errorEl) errorEl.textContent = '';
}
function buildAntigravityQuestionAnswers(item, draft) {
    const answers = {};
    const groups = antigravityGroupQuestions(item.questions || []);
    for (const group of groups) {
        const { primary, primaryIndex, other, otherIndex } = group;
        const key = antigravityQuestionKey(primary, primaryIndex);
        const prompt = primary.question || primary.title || primary.header || primary.label || key;
        const choices = antigravityQuestionChoices(primary);
        const multi = antigravityIsMultiSelect(primary);
        const otherKey = other ? antigravityQuestionKey(other, otherIndex) : '';
        const otherText = otherKey ? String(draft.values[otherKey] ?? '').trim() : '';

        let hasPrimary = false;
        if (multi) {
            const selected = (Array.isArray(draft.values[key]) ? draft.values[key] : [])
                .map(v => antigravityResolveChoiceValue(primary, v))
                .filter(v => v !== '' && v !== null && v !== undefined);
            if (selected.length > 0) {
                if (primary.minItems != null && selected.length < Number(primary.minItems)) {
                    return { error: `Select at least ${primary.minItems} option(s) for "${prompt}".`, focusKey: key };
                }
                if (primary.maxItems != null && selected.length > Number(primary.maxItems)) {
                    return { error: `Select at most ${primary.maxItems} option(s) for "${prompt}".`, focusKey: key };
                }
                answers[key] = selected;
                hasPrimary = true;
            } else if (primary.required && !otherText) {
                return { error: `Please select at least one option for "${prompt}".`, focusKey: key };
            }
        } else if (primary.type === 'boolean') {
            const val = draft.values[key];
            if (val === true || val === false) {
                answers[key] = val;
                hasPrimary = true;
            } else if (primary.required && !otherText) {
                return { error: `Please choose Yes or No for "${prompt}".`, focusKey: key };
            }
        } else if (['integer', 'number'].includes(primary.type)) {
            const raw = String(draft.values[key] ?? '').trim();
            if (raw === '') {
                if (primary.required) return { error: `Please enter a number for "${prompt}".`, focusKey: key };
            } else {
                const num = Number(raw);
                if (!Number.isFinite(num)) return { error: `Enter a valid number for "${prompt}".`, focusKey: key };
                if (primary.type === 'integer' && !Number.isInteger(num)) return { error: `Enter a whole number for "${prompt}".`, focusKey: key };
                if (primary.minimum != null && num < Number(primary.minimum)) return { error: `"${prompt}" must be at least ${primary.minimum}.`, focusKey: key };
                if (primary.maximum != null && num > Number(primary.maximum)) return { error: `"${prompt}" must be at most ${primary.maximum}.`, focusKey: key };
                answers[key] = num;
                hasPrimary = true;
            }
        } else if (choices.length > 0) {
            const raw = String(draft.values[key] ?? '').trim();
            if (raw !== '') {
                answers[key] = antigravityResolveChoiceValue(primary, raw);
                hasPrimary = true;
            } else if (primary.required && !otherText) {
                return { error: `Please select an option for "${prompt}".`, focusKey: key };
            }
        } else {
            const raw = String(draft.values[key] ?? '').trim();
            if (raw !== '') {
                answers[key] = raw;
                hasPrimary = true;
            } else if (primary.required) {
                return { error: `Please provide an answer for "${prompt}".`, focusKey: key };
            }
        }

        if (otherKey) {
            if (otherText !== '') {
                answers[otherKey] = otherText;
            } else if (other.required && !hasPrimary) {
                return { error: `Please answer "${prompt}".`, focusKey: otherKey };
            }
        }
    }
    return { answers };
}
async function respondAntigravityQuestion(form, action) {
    if (!form) return;
    const id = form.dataset.agyQuestion;
    if (antigravityQuestionPending.has(id)) return;
    const question = antigravityMessages.find(item => String(item.id) === String(id));
    if (!question || question.questionStatus !== 'pending') return;
    const draft = antigravityQuestionDraft(question, true);
    if (!draft || draft.pending) return;

    let answers = {};
    if (action !== 'cancel') {
        const built = buildAntigravityQuestionAnswers(question, draft);
        if (built.error) {
            draft.error = built.error;
            const errorEl = form.querySelector('.agy-question-error');
            if (errorEl) errorEl.textContent = built.error;
            const target = built.focusKey
                ? form.querySelector(`[data-agy-question-field="${CSS.escape(built.focusKey)}"]`)
                : null;
            target?.focus({ preventScroll: true });
            return;
        }
        answers = built.answers;
    }

    const sessionId = activeSessionId;
    antigravityQuestionPending.add(id);
    draft.pending = true;
    draft.error = '';
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn && action !== 'cancel') submitBtn.textContent = 'Sending answer…';
    form.querySelectorAll('button, input, textarea').forEach(el => { el.disabled = true; });
    try {
        await antigravityRequest('user-input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, answers, action })
        }, sessionId);
    } catch (error) {
        draft.error = error.message || 'Could not submit answer.';
        showAppToast(draft.error, 'error');
    } finally {
        antigravityQuestionPending.delete(id);
        draft.pending = false;
        if (sessionId === activeSessionId) renderAntigravityChat();
    }
}
function renderAntigravityCompaction(item) {
    const status = String(item.compactionStatus || item.status || '');
    const phase = ['running', 'in_progress', 'pending'].includes(status) ? 'running'
        : status === 'completed' ? 'completed' : ['failed', 'error'].includes(status) ? 'failed'
            : ['cancelled', 'canceled'].includes(status) ? 'cancelled' : 'ended';
    const titles = { running: 'Compacting context', completed: 'Context compacted', failed: 'Compaction failed', cancelled: 'Compaction stopped', ended: 'Compaction ended' };
    const timestamp = Number(item.completedAtMs || item.updatedAt || item.createdAt || 0);
    const date = timestamp > 0 ? new Date(timestamp) : null;
    const time = date && Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const description = phase === 'running' || !/^Compacting\b/i.test(item.text || '') ? item.text || '' : '';
    return `<div class="codex-compaction-card antigravity-compaction-card${phase === 'running' ? ' running' : ''}" data-agy-key="compaction-${escapeHtml(item.id || '')}" data-agy-compaction-phase="${phase}" role="status"><span class="codex-compaction-icon" aria-hidden="true">⇣</span><div><div class="codex-compaction-title">${titles[phase]}</div><div class="codex-compaction-meta">${escapeHtml([description, time].filter(Boolean).join(' · '))}</div></div></div>`;
}
function antigravityTurnKey(item) {
    return `${item.threadId || ''}:${item.turnId || ''}`;
}
function antigravityPermissionLayout(messages, permissions) {
    const byTool = new Map();
    const before = new Map();
    const tools = messages.filter(item => item.kind === 'tool');
    for (const request of permissions) {
        const providerId = String(request.toolUseId || request.toolCallId || request.providerId || request.id || '');
        const sameTurn = item => (!request.turnId || String(item.turnId || '') === String(request.turnId))
            && (!request.threadId || !item.threadId || String(item.threadId) === String(request.threadId));
        const candidates = tools.filter(item => sameTurn(item)
            && [item.id, item.providerId, item.toolUseId].some(id => id != null && String(id) === providerId));
        const tool = candidates[candidates.length - 1];
        if (tool) {
            if (!byTool.has(tool)) byTool.set(tool, []);
            byTool.get(tool).push(request);
            continue;
        }
        // Old snapshots may omit a tool association. Keep its audit in its turn,
        // before the reply, rather than placing completed approvals after all replies.
        const owned = messages.map((item, index) => ({ item, index })).filter(({ item }) => sameTurn(item));
        const timestamp = Number(request.createdAt || 0);
        const preceding = owned.filter(({ item }) => ['tool', 'reasoning', 'task-plan'].includes(item.kind)
            && (!timestamp || Number(item.createdAt || 0) <= timestamp));
        const reply = owned.find(({ item }) => item.kind === 'assistant' && (!timestamp || Number(item.createdAt || 0) >= timestamp));
        const boundary = owned.find(({ item }) => item.kind === 'turn-end');
        const index = preceding.length ? preceding[preceding.length - 1].index + 1
            : reply?.index ?? boundary?.index ?? (owned.length ? owned[owned.length - 1].index + 1 : 0);
        if (!before.has(index)) before.set(index, []);
        before.get(index).push({ kind: 'permission-audit', id: `permission-${request.id}`, turnId: request.turnId, threadId: request.threadId, request });
    }
    return { byTool, before };
}
function renderAntigravityReasoning(item, interactive, markdownOptions) {
    const html = renderMarkdown(item.text || '', markdownOptions);
    const showDetailBtn = item.hasDetail && !item.detailLoaded && !isAntigravityDetailInFlight(item.id);
    return `<details class="antigravity-reasoning" data-agy-key="reasoning-${escapeHtml(item.id)}" data-agy-message-id="${escapeHtml(item.id)}"><summary>Thinking</summary><div class="antigravity-reasoning-body">${window.gladConversationPages?.body(item, html, interactive) || html}${showDetailBtn ? `<button class="small-btn" data-agy-detail="${escapeHtml(item.id)}"${interactive ? '' : ' disabled'}>Load details</button>` : ''}</div></details>`;
}
function renderAntigravityPlan(item, state, turnEnd, floating = false) {
    const plan = (item.plan || item.steps || []).map(step => ({ ...step, step: step.step || step.content,
        status: step.status === 'in_progress' ? 'inProgress' : step.status }));
    return renderAgentPlan({ ...item, plan, planTurnStatus: turnEnd?.turnStatus || turnEnd?.status
        || (state.turnId === item.turnId && state.canAbort ? 'running' : item.planTurnStatus) },
    { label: 'Tasks', keyPrefix: 'antigravity-plan', floating, initiallyOpen: true });
}
function renderAntigravityInlineSubagent(sub) {
    const running = sub.phase === 'running';
    return `<button type="button" class="agy-inline-subagent ${running ? 'running' : 'settled'}" data-agy-key="inline-subagent-${escapeHtml(sub.id)}" data-agy-open-subagent="${escapeHtml(sub.id)}">
        ${running ? '<span class="agy-subagent-spinner" aria-hidden="true"></span>' : '<span aria-hidden="true">↳</span>'}
        <span class="agy-inline-subagent-copy">
            <span class="agy-inline-subagent-title"><strong>${escapeHtml(sub.name || 'Subagent')}</strong>${sub.role ? `<span class="agy-subagent-role-badge">${escapeHtml(sub.role)}</span>` : ''}</span>
            ${sub.taskSummary ? `<span class="agy-inline-subagent-summary">${escapeHtml(sub.taskSummary)}</span>` : ''}
        </span>
        <span class="agy-subagent-phase-pill ${escapeHtml(sub.phase)}">${escapeHtml(sub.phaseLabel || sub.phase)}</span>
        <span class="agy-inline-subagent-chevron" aria-hidden="true">›</span>
    </button>`;
}
function antigravitySubagentLayout(messages, subagents) {
    const byTool = new Map();
    const byTurn = new Map();
    if (!subagents?.length) return { byTool, byTurn };
    const tools = messages.filter(item => item.kind === 'tool');
    const turnKeys = new Map();
    const turnWindows = [];
    let currentTurnKey = null;
    for (const item of messages) {
        const key = antigravityTurnKey(item);
        if (item.turnId && !turnKeys.has(String(item.turnId))) turnKeys.set(String(item.turnId), key);
        if (item.turnId && key !== currentTurnKey) {
            currentTurnKey = key;
            const start = Number(item.createdAt || 0);
            turnWindows.push({ key, turnId: String(item.turnId), start, end: start });
        }
        if (turnWindows.length && key === turnWindows[turnWindows.length - 1].key) {
            const ts = Number(item.completedAtMs || item.updatedAt || item.createdAt || 0);
            if (ts > 0) {
                const win = turnWindows[turnWindows.length - 1];
                if (!win.start || ts < win.start) win.start = ts;
                if (ts > win.end) win.end = ts;
            }
        }
    }
    for (const sub of subagents) {
        const callId = String(sub.parentToolCallId || '');
        if (callId) {
            const matchedTool = tools.find(item => [item.id, item.providerId, item.toolUseId].some(id => id != null && String(id) === callId));
            if (matchedTool) {
                if (!byTool.has(matchedTool)) byTool.set(matchedTool, []);
                byTool.get(matchedTool).push(sub);
                continue;
            }
        }
        const subTurnId = String(sub.turnId || '');
        if (subTurnId && turnKeys.has(subTurnId)) {
            const key = turnKeys.get(subTurnId);
            if (!byTurn.has(key)) byTurn.set(key, []);
            byTurn.get(key).push(sub);
            continue;
        }
        const subTime = Number(sub.createdAtMs || sub.createdAt || 0);
        if (subTime > 0 && turnWindows.length) {
            const matchedWin = turnWindows.find((win, idx) => {
                if (!win.start) return false;
                const nextStart = turnWindows[idx + 1]?.start || (win.end > win.start ? win.end + 5000 : Infinity);
                return subTime >= win.start - 1000 && subTime <= nextStart;
            });
            if (matchedWin) {
                if (!byTurn.has(matchedWin.key)) byTurn.set(matchedWin.key, []);
                byTurn.get(matchedWin.key).push(sub);
            }
        }
    }
    return { byTool, byTurn };
}
function renderAntigravityWorkGroup(items, permissionsByTool, state, turnEnd, interactive, markdownOptions, turnSubagents = []) {
    const first = items[0];
    const active = !turnEnd && ['running', 'thinking', 'waiting_approval', 'waiting_input', 'stopping'].includes(state.status)
        && (!state.turnId || String(state.turnId) === String(first.turnId));
    const endStatus = turnEnd?.turnStatus || turnEnd?.status || '';
    const failed = endStatus === 'failed' || items.some(item => ['failed', 'error'].includes(item.toolStatus || item.status));
    const phase = active ? 'running' : ['cancelled', 'canceled'].includes(endStatus) ? 'cancelled' : failed ? 'failed' : 'ended';
    const tools = items.filter(item => item.kind === 'tool');
    const plans = items.filter(item => item.kind === 'task-plan');
    const permissions = items.flatMap(item => item.kind === 'permission-audit' ? [item.request] : permissionsByTool.get(item) || []);
    const starts = items.map(i => Number(i.createdAt || 0)).filter(n => n > 0);
    const ends = items.map(i => Number(i.completedAtMs || i.updatedAt || i.createdAt || 0)).filter(n => n > 0);
    if (Number(turnEnd?.createdAt) > 0) ends.push(Number(turnEnd.createdAt));
    const durationMs = Number(turnEnd?.durationMs) || (starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : 0);
    const duration = !active ? formatAntigravityDuration(durationMs) : '';
    const label = active ? tools.length || plans.length ? 'Working' : 'Thinking'
        : phase === 'cancelled' ? 'Work stopped' : phase === 'failed' ? 'Work finished with errors' : tools.length || plans.length ? 'Worked' : 'Thought';
    const summary = [label,
        ...(tools.length ? [`${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`] : []),
        ...(plans.length ? [`${plans.length} ${plans.length === 1 ? 'plan' : 'plans'}`] : []),
        ...(turnSubagents.length ? [`${turnSubagents.length} ${turnSubagents.length === 1 ? 'subagent' : 'subagents'}`] : []),
        ...(permissions.some(request => request.status === 'denied') ? ['Approval denied'] : [])].join(' · ');
    const history = [];
    const pending = [];
    for (const item of items) {
        const requests = item.kind === 'permission-audit' ? [item.request] : permissionsByTool.get(item) || [];
        const awaiting = requests.some(request => request.status === 'pending');
        let html = '';
        if (item.kind === 'tool') html = renderAntigravityTool(item, interactive, requests);
        if (item.kind === 'reasoning') html = renderAntigravityReasoning(item, interactive, markdownOptions);
        if (item.kind === 'task-plan') html = renderAntigravityPlan(item, state, turnEnd);
        if (item.kind === 'permission-audit') html = renderAntigravityInlinePermission(item.request, interactive);
        (awaiting ? pending : history).push(html);
    }
    const activeSubs = turnSubagents.filter(sub => sub.phase === 'running');
    const settledSubs = turnSubagents.filter(sub => sub.phase !== 'running');
    if (settledSubs.length) {
        history.push(`<div class="agy-turn-subagents settled">${settledSubs.map(renderAntigravityInlineSubagent).join('')}</div>`);
    }
    const ids = items.filter(item => item.hasDetail).map(item => item.id);
    // A permission inserted before existing work must not replace its DOM anchor.
    const anchor = items.find(item => item.kind !== 'permission-audit') || first;
    const key = `workgroup-${anchor.turnId || 'history'}-${anchor.id || anchor.providerId || ''}`;
    const detailsHtml = history.length
        ? `<details class="codex-work-group antigravity-work-group" data-agy-key="${escapeHtml(key)}" data-agy-work-phase="${phase}"${ids.length ? ` data-agy-detail-ids="${escapeHtml(JSON.stringify(ids))}"` : ''}><summary><span>${escapeHtml(summary)}</span>${duration ? `<span class="codex-tool-duration">${escapeHtml(duration)}</span>` : ''}</summary><div class="codex-work-group-body">${history.join('')}</div></details>`
        : '';
    const activeSubsHtml = activeSubs.length
        ? `<div class="agy-turn-subagents active">${activeSubs.map(renderAntigravityInlineSubagent).join('')}</div>`
        : '';
    return `<div class="antigravity-work-segment" data-agy-key="segment-${escapeHtml(key)}" data-agy-turn-id="${escapeHtml(first.turnId || '')}">${detailsHtml}${activeSubsHtml}${pending.length ? `<div class="antigravity-pending-work">${pending.join('')}</div>` : ''}</div>`;
}
function renderAntigravityMessageTime(item) {
    if (item.kind === 'assistant' && item.streaming) return '';
    // A native replay may know when a message started without knowing when its
    // last token arrived. updatedAt is a replay/detail clock and is never used.
    const completedAt = item.kind === 'assistant' ? Number(item.completedAtMs) : NaN;
    const completed = Number.isFinite(completedAt) && completedAt > 0 && Number.isFinite(new Date(completedAt).getTime());
    const timestamp = completed ? completedAt : Number(item.createdAt);
    const date = new Date(timestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(date.getTime())) {
        return '';
    }
    const label = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const description = item.kind === 'assistant' ? completed ? 'Completed at' : 'Message started at' : 'Message sent at';
    return `<time class="codex-message-time antigravity-message-time" datetime="${escapeHtml(date.toISOString())}" title="${escapeHtml(`${description} ${date.toLocaleString()}`)}">${escapeHtml(label)}</time>`;
}
function renderAntigravityMessageMeta(item, context = null) {
    const time = renderAntigravityMessageTime(item);
    const meter = renderAgentContextMeter(context);
    return time || meter ? `<div class="codex-message-meta antigravity-message-meta">${time}${meter}</div>` : '';
}
function buildAntigravityConversationHtml(messages = antigravityMessages, permissions = antigravityPendingPermissions, state = antigravityState, markdownOptions = {}) {
    const interactive = messages === antigravityMessages;
    const { byTool, before } = antigravityPermissionLayout(messages, permissions);
    const turnEnds = new Map(messages.filter(item => item.kind === 'turn-end').map(item => [antigravityTurnKey(item), item]));
    const lastAssistantByTurn = new Map();
    for (const item of messages) if (item.kind === 'assistant') lastAssistantByTurn.set(antigravityTurnKey(item), item);
    const isActiveTurnState = ['running', 'thinking', 'waiting_approval', 'waiting_input', 'stopping'].includes(state.status);
    const floatingPlan = messages.findLast(item => item.kind === 'task-plan'
        && !turnEnds.get(antigravityTurnKey(item))
        && (item.planTurnStatus === 'running' || (isActiveTurnState && (!state.turnId || String(state.turnId) === String(item.turnId)))));
    const subagents = interactive ? (window.gladAntigravitySubagents?.getItems?.() || []) : [];
    const subLayout = antigravitySubagentLayout(messages, subagents);
    const placedSubagents = new Set();
    const entries = [];
    for (let index = 0; index <= messages.length; index++) {
        entries.push(...(before.get(index) || []));
        if (index < messages.length && messages[index] !== floatingPlan) entries.push(messages[index]);
    }
    const parts = [];
    let operations = [];
    const takeTurnSubagents = (ops) => {
        const collected = [];
        for (const op of ops) {
            for (const sub of subLayout.byTool.get(op) || []) {
                if (!placedSubagents.has(sub.id)) { placedSubagents.add(sub.id); collected.push(sub); }
            }
        }
        const tKey = antigravityTurnKey(ops[0]);
        for (const sub of subLayout.byTurn.get(tKey) || []) {
            if (!placedSubagents.has(sub.id)) { placedSubagents.add(sub.id); collected.push(sub); }
        }
        return collected;
    };
    const flush = () => {
        if (!operations.length) return;
        const turnSubs = takeTurnSubagents(operations);
        parts.push(renderAntigravityWorkGroup(operations, byTool, state, turnEnds.get(antigravityTurnKey(operations[0])), interactive, markdownOptions, turnSubs));
        operations = [];
    };
    const flushUnrenderedTurnSubagents = (turnKey) => {
        const remaining = (subLayout.byTurn.get(turnKey) || []).filter(sub => !placedSubagents.has(sub.id));
        if (!remaining.length) return;
        for (const sub of remaining) placedSubagents.add(sub.id);
        parts.push(`<div class="agy-turn-subagents" data-agy-key="turn-subagents-${escapeHtml(turnKey)}">${remaining.map(renderAntigravityInlineSubagent).join('')}</div>`);
    };
    for (const item of entries) {
        if (['reasoning', 'tool', 'task-plan', 'permission-audit'].includes(item.kind)) {
            if (operations.length && antigravityTurnKey(operations[0]) !== antigravityTurnKey(item)) flush();
            operations.push(item);
            continue;
        }
        flush();
        if (item.kind === 'turn-end') {
            flushUnrenderedTurnSubagents(antigravityTurnKey(item));
            continue;
        }
        if (item.kind === 'turn-start') continue;
        if (item.kind === 'question') { const html = renderAntigravityQuestion(item, interactive); parts.push(window.gladConversationPages?.body(item, html, interactive) || html); continue; }
        if (item.kind === 'status') { parts.push(renderAntigravityStatus(item)); continue; }
        if (item.kind === 'compaction') { const html = renderAntigravityCompaction(item); parts.push(window.gladConversationPages?.body(item, html, interactive) || html); continue; }
        const kind = item.kind === 'user' || item.kind === 'assistant' ? item.kind : 'event';
        if (kind === 'assistant') flushUnrenderedTurnSubagents(antigravityTurnKey(item));
        const context = kind === 'assistant' && lastAssistantByTurn.get(antigravityTurnKey(item)) === item
            ? turnEnds.get(antigravityTurnKey(item))?.context : null;
        const attachments = (item.attachments || []).map(attachment => `<span class="claude-message-attachment">${escapeHtml(attachment.name || 'Attachment')}</span>`).join('');
        if (kind === 'event') {
            const error = item.level === 'error' || item.kind === 'error';
            const html = escapeHtml(item.text || '').replace(/\n/g, '<br>');
            parts.push(`<div class="codex-message event${error ? ' error' : ''}" data-agy-key="message-${escapeHtml(item.id)}">${window.gladConversationPages?.body(item, html, interactive) || html}${renderAntigravityMessageMeta(item)}</div>`);
        } else {
            const copyBtn = `<button type="button" class="msg-copy-btn" data-copy-message aria-label="Copy message" title="Copy message"></button>`;
            parts.push(`<div class="codex-message-block ${kind}" data-agy-key="message-${escapeHtml(item.id)}"><div class="codex-message ${kind}">${copyBtn}${window.gladConversationPages ? window.gladConversationPages.body(item, renderMarkdown(item.text || '', markdownOptions), messages === antigravityMessages) : renderMarkdown(item.text || '', markdownOptions)}${attachments ? `<div class="claude-message-attachments">${attachments}</div>` : ''}</div>${renderAntigravityMessageMeta(item, context)}</div>`);
        }
    }
    flush();
    for (const [turnKey, list] of subLayout.byTurn) {
        const remaining = list.filter(sub => !placedSubagents.has(sub.id));
        if (remaining.length) {
            for (const sub of remaining) placedSubagents.add(sub.id);
            parts.push(`<div class="agy-turn-subagents" data-agy-key="turn-subagents-${escapeHtml(turnKey)}">${remaining.map(renderAntigravityInlineSubagent).join('')}</div>`);
        }
    }
    const working = `<div class="codex-working-indicator" role="status" aria-label="Antigravity is working" title="Antigravity is working"${state.status === 'running' ? '' : ' style="display:none"'}></div>`;
    const dock = `<div class="codex-plan-dock${floatingPlan ? ' has-plan' : ''}">${floatingPlan ? renderAntigravityPlan(floatingPlan, state, null, true) : working}</div>`;
    return `<div class="codex-conversation antigravity-conversation">${window.gladConversationPages ? window.gladConversationPages.header('antigravity', messages) : ''}${dock}${parts.join('') || (floatingPlan ? '' : '<div class="codex-message event">Send a message to start Antigravity.</div>')}</div>`;
}
function antigravityDomKey(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const key = node.getAttribute('data-agy-key') || node.getAttribute('data-agy-permission') || node.getAttribute('data-codex-key');
    if (key) return `${node.nodeName}:${key}`;
    const question = node.getAttribute('data-agy-question');
    if (question) return `question:${question}`;
    if (node.hasAttribute('data-agy-question-option')) return `agy-opt:${node.getAttribute('data-agy-question-field') || ''}:${node.getAttribute('data-agy-question-option') || ''}`;
    if (node.matches('input[name], select[name], textarea[name]')) return `field:${node.nodeName}:${node.name}`;
    if (node.classList.contains('markdown-diagram')) return `diagram:${node.getAttribute('data-diagram-source')}`;
    return '';
}
function syncAntigravityDom(current, next) {
    if (gladMarkdownRich.preserveDiagram(current, next)) return current;
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName
        || antigravityDomKey(current) !== antigravityDomKey(next)) {
        const replacement = next.cloneNode(true);
        current.replaceWith(replacement);
        return replacement;
    }
    if (current.nodeType === Node.TEXT_NODE || current.nodeType === Node.COMMENT_NODE) {
        if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
        return current;
    }
    // Native details and diagram Source disclosures are local UI state.
    const preserveOpen = current.nodeName === 'DETAILS';
    for (const attribute of Array.from(current.attributes || [])) {
        if (!next.hasAttribute(attribute.name) && !(preserveOpen && attribute.name === 'open')) current.removeAttribute(attribute.name);
    }
    for (const attribute of Array.from(next.attributes || [])) {
        if (!(preserveOpen && attribute.name === 'open') && current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
    }
    const nextChildren = Array.from(next.childNodes);
    const nextKeys = new Set(nextChildren.map(antigravityDomKey).filter(Boolean));
    // Remove obsolete keyed siblings first, so inserting/removing a work group
    // does not move an unchanged reply (and the user's text selection with it).
    for (const child of Array.from(current.childNodes)) {
        const key = antigravityDomKey(child);
        if (key && !nextKeys.has(key)) child.remove();
    }
    const keyed = new Map();
    for (const child of Array.from(current.childNodes)) {
        const key = antigravityDomKey(child);
        if (!key) continue;
        if (!keyed.has(key)) keyed.set(key, []);
        keyed.get(key).push(child);
    }
    const retained = new Set();
    let cursor = current.firstChild;
    for (const nextChild of nextChildren) {
        const key = antigravityDomKey(nextChild);
        let child = key ? keyed.get(key)?.find(node => !retained.has(node))
            : cursor && !antigravityDomKey(cursor) ? cursor : null;
        if (!child) {
            child = nextChild.cloneNode(true);
            current.insertBefore(child, cursor);
        } else {
            if (child !== cursor) current.insertBefore(child, cursor);
            child = syncAntigravityDom(child, nextChild);
        }
        retained.add(child);
        cursor = child.nextSibling;
    }
    for (const child of Array.from(current.childNodes)) if (!retained.has(child)) child.remove();
    return current;
}
function requestAntigravityGroupDetails(details) {
    if (!details.open || !details.dataset.agyDetailIds) return;
    let ids = [];
    try { ids = JSON.parse(details.dataset.agyDetailIds); } catch (_) {}
    const missing = ids.filter(id => {
        const item = antigravityMessages.find(item => String(item.id) === String(id));
        return item?.hasDetail && !item.detailLoaded;
    });
    if (missing.length) requestAntigravityDetails(missing);
}
function installAntigravityTranscriptHandlers(host) {
    if (host.dataset.disclosureHandlers === 'true') return;
    host.dataset.disclosureHandlers = 'true';
    host.addEventListener('click', event => {
        const summary = event.target.closest('summary');
        if (summary?.parentElement instanceof HTMLDetailsElement) rememberAntigravityDisclosure(summary.parentElement, !summary.parentElement.open);
    });
    host.addEventListener('toggle', event => {
        const details = event.target;
        if (details instanceof HTMLDetailsElement) requestAntigravityGroupDetails(details);
    }, true);
}
function renderAntigravityChat() {
    if (window.gladPresentation?.defer('antigravity', renderAntigravityChat)) return;
    if (antigravityRenderFrame !== null) return;
    antigravityRenderFrame = requestAnimationFrame(() => {
        antigravityRenderFrame = null;
        if (!isAntigravitySession() || window.gladPresentation?.defer('antigravity', renderAntigravityChat)) return;
        const host = document.getElementById('antigravity-chat-container');
        installAntigravityTranscriptHandlers(host);
        const bottom = host.scrollHeight - host.scrollTop - host.clientHeight < 60;
        const scrollTop = host.scrollTop;
        const previous = new Map(Array.from(host.querySelectorAll('details')).filter(item => antigravityDisclosureKey(item)).map(item => [antigravityDisclosureKey(item), { open: item.open, permissionState: item.dataset.agyPermissionState || '' }]));
        const focused = document.activeElement;
        const focusQuestion = focused?.closest('[data-agy-question]')?.dataset.agyQuestion;
        const focusName = focused?.name;
        const focusField = focused?.dataset?.agyQuestionField;
        const focusOption = focused?.dataset?.agyQuestionOption;
        const selection = typeof focused?.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
        const template = document.createElement('template');
        template.innerHTML = buildAntigravityConversationHtml();
        const next = template.content.firstElementChild;
        if (host.firstElementChild) syncAntigravityDom(host.firstElementChild, next);
        else host.appendChild(next);
        host.querySelectorAll('details').forEach(item => {
            const key = antigravityDisclosureKey(item);
            if (!key) return;
            const choice = antigravityDisclosureChoiceKey(item);
            const old = previous.get(key);
            const resolvedApproval = old?.permissionState === 'pending' && item.dataset.agyPermissionState !== 'pending' && item.hasAttribute('data-agy-permission');
            if (resolvedApproval) { item.open = false; antigravityDisclosureChoices.delete(choice); }
            else if (antigravityDisclosureChoices.has(choice)) item.open = antigravityDisclosureChoices.get(choice);
            else if (old && old.permissionState === (item.dataset.agyPermissionState || '')) item.open = old.open;
        });
        if (focusQuestion && (focusName || focusField)) {
            const form = Array.from(host.querySelectorAll('[data-agy-question]')).find(form => form.dataset.agyQuestion === focusQuestion);
            let field = null;
            if (form && focusOption !== undefined && focusField) {
                field = form.querySelector(`[data-agy-question-option="${CSS.escape(focusOption)}"][data-agy-question-field="${CSS.escape(focusField)}"]`);
            } else if (form && focusName) {
                field = Array.from(form.elements || []).find(el => el.name === focusName);
            }
            if (field && document.activeElement !== field) field.focus({ preventScroll: true });
            if (field && selection && typeof field.setSelectionRange === 'function'
                && (field.selectionStart !== selection[0] || field.selectionEnd !== selection[1])) field.setSelectionRange(...selection);
        }
        host.querySelectorAll('details[open][data-agy-detail-ids]').forEach(requestAntigravityGroupDetails);
        gladMarkdownRich.renderDiagrams(host);
        window.gladMarkdownHighlight?.highlightContainer(host);
        host.scrollTop = bottom ? host.scrollHeight : scrollTop;
        window.gladAntigravitySubagents?.sync();
    });
}
async function toggleAntigravityResumePanel() {
    const panel = document.getElementById('antigravity-resume-panel');
    const open = panel.hidden;
    closeAntigravityActionPanels();
    panel.hidden = !open;
    const trigger = document.getElementById('antigravity-resume-btn');
    trigger.setAttribute('aria-expanded', String(open));
    trigger.classList.toggle('active', open);
    if (panel.hidden) return;
    panel.innerHTML = 'Loading conversations…';
    updateTerminalControlsHeight();
    const sessionId = activeSessionId;
    try {
        const data = await antigravityRequest('resume-sessions', {}, sessionId);
        if (sessionId !== activeSessionId) return;
        panel.innerHTML = `<strong>Resume Antigravity conversation</strong>${(data.items || []).map(item => `<div class="antigravity-history-row"><span>${escapeHtml(item.title || item.name || item.id || item.sessionId)}<small>${escapeHtml(item.cwd || '')}</small></span><button class="small-btn" data-agy-preview="${escapeHtml(item.sessionId || item.id)}">Preview</button><button class="small-btn primary" data-agy-resume="${escapeHtml(item.sessionId || item.id)}">Resume</button></div>`).join('') || '<p>No saved conversations.</p>'}<div id="antigravity-history-preview"></div>`;
    } catch (error) { if (sessionId === activeSessionId) panel.textContent = error.message; }
    updateTerminalControlsHeight();
}
async function previewAntigravitySession(id) {
    const sessionId = activeSessionId;
    const sessionEpoch = antigravitySessionEpoch;
    const requestSequence = ++antigravityPreviewRequestSequence;
    const panel = document.getElementById('antigravity-resume-panel');
    panel.dataset.previewId = id;
    const isCurrent = () => isAntigravitySession() && sessionId === activeSessionId
        && sessionEpoch === antigravitySessionEpoch && requestSequence === antigravityPreviewRequestSequence
        && panel.dataset.previewId === id && !panel.hidden;
    try {
        const data = await antigravityRequest(`session-preview?sessionId=${encodeURIComponent(id)}&history=tail`, {}, sessionId);
        if (!isCurrent()) return;
        const preview = document.getElementById('antigravity-history-preview');
        if (!preview) return;
        const label = ['native-log-tail', 'native-log'].includes(data.historySource) ? `<p class="codex-lazy-detail">Recent native log preview${data.partial ? ' · partial history' : ''}</p>` : '';
        preview.innerHTML = label + buildAntigravityConversationHtml(data.messages || [], [], {}, { sessionId });
        gladMarkdownRich.renderDiagrams(preview);
        window.gladMarkdownHighlight?.highlightContainer(preview);
    } catch (error) { if (isCurrent()) showAppToast(error.message); }
}
async function resumeAntigravitySession(id) {
    if (!antigravityReadyForInput()) return;
    const sessionId = activeSessionId;
    antigravityResumePending = true;
    applyAntigravityState({});
    try {
        const data = await antigravityRequest('resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: id }) }, sessionId);
        if (sessionId !== activeSessionId) return;
        closeAntigravityActionPanels();
        if (data.state) applyAntigravityState(data.state);
    } catch (error) { showAppToast(error.message); }
    finally { if (sessionId === activeSessionId) { antigravityResumePending = false; applyAntigravityState({}); } }
}
async function toggleAntigravityCommands() {
    const panel = document.getElementById('antigravity-command-panel');
    const open = panel.hidden;
    closeAntigravityActionPanels();
    panel.hidden = !open;
    const trigger = document.getElementById('antigravity-commands-btn');
    trigger.setAttribute('aria-expanded', String(open));
    trigger.classList.toggle('active', open);
    if (panel.hidden) return;
    panel.textContent = 'Loading commands…';
    updateTerminalControlsHeight();
    const sessionId = activeSessionId;
    try {
        const data = await antigravityRequest('commands', {}, sessionId);
        if (sessionId !== activeSessionId) return;
        panel.innerHTML = (data.items || []).map(command => `<button class="small-btn" data-agy-command="${escapeHtml(command.name || command.command)}" title="${escapeHtml(command.description || '')}">/${escapeHtml(command.name || command.command)}</button>`).join('') || 'No commands available.';
    } catch (error) { if (sessionId === activeSessionId) panel.textContent = error.message; }
    updateTerminalControlsHeight();
}
document.addEventListener('change', event => {
    if (event.target.matches('[data-agy-config]')) void updateAntigravitySetting(event.target.dataset.agyConfig, event.target.value);
});
document.addEventListener('input', event => {
    const target = event.target;
    if (!isAntigravitySession() || !target?.closest?.('#antigravity-chat-container [data-agy-question]')) return;
    if (target.matches('[data-agy-question-field]')) handleAntigravityQuestionFieldInput(target);
});
document.addEventListener('keydown', event => {
    if (!isAntigravitySession() || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    const form = event.target?.closest?.('#antigravity-chat-container form[data-agy-question]');
    if (!form) return;
    event.preventDefault();
    void respondAntigravityQuestion(form, 'accept');
});
document.addEventListener('submit', event => {
    if (!event.target.matches('[data-agy-question]')) return;
    event.preventDefault();
    if (event.target.closest('#antigravity-chat-container')) void respondAntigravityQuestion(event.target, 'accept');
});
document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || !isAntigravitySession()) return;
    if (button.hasAttribute('data-agy-permission-option')) respondAntigravityPermission(button.closest('[data-agy-permission]').dataset.agyPermission, button.dataset.agyPermissionOption);
    if (button.hasAttribute('data-agy-question-option') && button.closest('#antigravity-chat-container')) handleAntigravityQuestionOptionClick(button);
    if (button.hasAttribute('data-agy-question-cancel')) void respondAntigravityQuestion(button.closest('form'), 'cancel');
    if (button.hasAttribute('data-agy-detail')) requestAntigravityDetails(button.dataset.agyDetail, true);
    if (button.hasAttribute('data-agy-preview')) void previewAntigravitySession(button.dataset.agyPreview);
    if (button.hasAttribute('data-agy-resume')) void resumeAntigravitySession(button.dataset.agyResume);
    if (button.hasAttribute('data-agy-command')) { inputEl.value = '/' + button.dataset.agyCommand; inputEl.focus(); }
});

function requestAntigravityDetails(idOrIds, retry = false) {
    const rawList = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
    const now = Date.now();
    for (const [key, request] of antigravityDetailRequests) if (request.until <= now) antigravityDetailRequests.delete(key);
    const batch = [];
    for (const raw of rawList) {
        const id = String(raw);
        if (!id) continue;
        if (retry) antigravityDetailFailures.delete(id);
        if (antigravityDetailFailures.has(id)) continue;
        if (isAntigravityDetailInFlight(id)) continue;
        if (!batch.includes(id)) batch.push(id);
    }
    if (!batch.length) return;
    const requestId = crypto.randomUUID?.() || `agy-detail-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    if (antigravitySend({ type: 'antigravity-detail-request', requestId, ids: batch })) {
        antigravityDetailRequests.set(requestId, { ids: batch, until: now + 15000 });
    }
}
document.getElementById('antigravity-chat-container').addEventListener('toggle', event => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement) || !details.open || !details.dataset.agyMessageId) return;
    const item = antigravityMessages.find(item => String(item.id) === details.dataset.agyMessageId);
    if (item?.hasDetail && !item.detailLoaded) requestAntigravityDetails(item.id);
}, true);
