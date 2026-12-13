// Antigravity subagents: on-demand polling, inline turn cards, attention pill, and standalone detail modal.
(() => {
    const POLL_MS = 3000;
    const MAX_MESSAGES = 600;
    const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
    const chat = document.getElementById('antigravity-chat-container');
    const view = document.getElementById('terminal-view');

    let current = null;
    let modalOpen = false;
    let selectedId = null;

    function normalizePhase(item) {
        const phase = String(item?.phase || '').toLowerCase();
        if (['running', 'completed', 'terminated', 'idle'].includes(phase)) return phase;
        const activity = String(item?.activity || '').toLowerCase();
        if (activity === 'running') return 'running';
        if (activity === 'terminated' || item?.nativeStatus === 'SUBAGENT_STATE_TERMINATED') return 'terminated';
        if (activity === 'idle') return 'idle';
        return 'completed';
    }

    function phaseLabel(phase) {
        const labels = {
            running: 'Running',
            completed: 'Completed',
            terminated: 'Ended',
            idle: 'Idle'
        };
        return labels[phase] || 'Completed';
    }

    function formatTime(value) {
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) return '';
        const date = new Date(num);
        return Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
    }

    function visible() {
        return !document.hidden
            && (!window.gladPresentation || window.gladPresentation.visible())
            && isAntigravitySession()
            && Boolean(activeSessionId)
            && Boolean(activeSessionHydrated)
            && view.classList.contains('active')
            && chat.style.display !== 'none';
    }

    function parentId() {
        return String(antigravityState.nativeConversationId || antigravityState.antigravitySessionId || '');
    }

    function owned(state) {
        return current === state
            && visible()
            && state.parent === parentId()
            && state.session === activeSessionId;
    }

    function hasRunning(state = current) {
        return Boolean(state?.items?.some(item => normalizePhase(item) === 'running'));
    }

    function shouldPoll(state = current) {
        if (!state || !owned(state)) return false;
        if (modalOpen) return true;
        if (antigravityState.status && antigravityState.status !== 'idle') return true;
        if (hasRunning(state)) return true;
        return false;
    }

    function stopTimer(state = current) {
        if (state?.timer) {
            clearTimeout(state.timer);
            state.timer = null;
        }
    }

    function scheduleNextPoll(state = current) {
        if (!state) return;
        stopTimer(state);
        if (shouldPoll(state)) {
            state.timer = setTimeout(() => void poll(state), POLL_MS);
        }
    }

    function getItems() {
        if (!current || !isAntigravitySession() || current.session !== activeSessionId) return [];
        return current.items.map(item => ({
            ...item,
            phase: normalizePhase(item),
            phaseLabel: phaseLabel(normalizePhase(item))
        }));
    }

    function getRunningCount() {
        return getItems().filter(item => item.phase === 'running').length;
    }

    function syncToolbarButton() {
        const button = document.getElementById('antigravity-subagents-btn');
        const badge = document.getElementById('antigravity-subagents-count');
        if (!button) return;
        const items = getItems();
        const running = items.filter(item => item.phase === 'running').length;
        button.hidden = !isAntigravitySession() || items.length === 0;
        if (badge) badge.textContent = String(items.length);
        button.classList.toggle('has-running', running > 0);
        const label = running > 0
            ? `Subagents (${items.length}, ${running} running)`
            : `Subagents (${items.length})`;
        button.title = label;
        button.setAttribute('aria-label', label);
    }

    function reset() {
        if (current) {
            stopTimer(current);
            current.controller.abort();
            for (const entry of current.transcripts.values()) entry.controller?.abort();
        }
        current = null;
        if (modalOpen) closeModal();
        selectedId = null;
        document.getElementById('antigravity-subagents')?.remove();
        syncToolbarButton();
        if (typeof renderAntigravityAttention === 'function' && isAntigravitySession()) {
            renderAntigravityAttention();
        }
    }

    async function request(state, suffix = '', query = '', signal = state.controller.signal) {
        const response = await fetchWithTimeout(
            `/api/sessions/${encodeURIComponent(state.session)}/antigravity-subagents${suffix}${query}`,
            { signal, cache: 'no-store' },
            15000
        );
        const data = await response.json();
        if (!response.ok || data.success === false) {
            throw new Error(data.error || `Subagent history unavailable (HTTP ${response.status})`);
        }
        if (!owned(state) || (data.parentSessionId && data.parentSessionId !== state.parent)) return null;
        return data;
    }

    function ensureTranscript(state, item) {
        let entry = state.transcripts.get(item.id);
        if (!entry) {
            entry = {
                id: item.id,
                messages: [],
                before: '',
                loaded: false,
                loading: false,
                limited: false,
                revision: '',
                loadedRevision: '',
                transcriptEpoch: '',
                note: '',
                error: false,
                controller: null
            };
            state.transcripts.set(item.id, entry);
        }
        entry.revision = item.revision || `${item.lastActivityAt || 0}:${normalizePhase(item)}`;
        entry.hasTranscript = item.hasTranscript !== false;
        return entry;
    }

    function windowNote(entry, omitted = 0, older = false) {
        const summary = omitted > 0
            ? `Showing the ${older ? 'earlier' : 'newest'} ${MAX_MESSAGES} messages (${omitted} ${older ? 'newer' : 'earlier'} omitted).`
            : `Showing ${MAX_MESSAGES} messages in this window.`;
        return summary + (entry.before ? ' Use Load earlier to browse older records.' : '');
    }

    async function loadTranscript(state, id, older = false) {
        const item = state.items.find(i => i.id === id);
        if (!item || !owned(state)) return;
        const entry = ensureTranscript(state, item);
        if (!entry.hasTranscript || entry.loading || (entry.limited && !older)) return;
        const before = older ? entry.before : '';
        if (older && !before) return;

        entry.loading = true;
        entry.error = false;
        entry.note = older ? 'Loading earlier records…' : 'Loading transcript…';
        const revision = entry.revision;
        const controller = new AbortController();
        entry.controller?.abort();
        entry.controller = controller;
        const abort = () => controller.abort();
        state.controller.signal.addEventListener('abort', abort, { once: true });
        if (modalOpen && selectedId === id) renderModal();

        try {
            const data = await request(
                state,
                `/${encodeURIComponent(id)}`,
                `?limit=40${before ? `&before=${encodeURIComponent(before)}` : ''}`,
                controller.signal
            );
            if (!data || controller.signal.aborted || entry.controller !== controller) return;
            if (entry.transcriptEpoch && data.transcriptEpoch && entry.transcriptEpoch !== data.transcriptEpoch) {
                entry.messages = [];
                entry.before = '';
                entry.loaded = false;
                entry.limited = false;
            }
            entry.transcriptEpoch = data.transcriptEpoch || entry.transcriptEpoch;
            const merged = new Map(entry.messages.map(m => [m.id, m]));
            for (const m of data.messages || []) merged.set(m.id, m);
            const messages = [...merged.values()].sort(
                (a, b) => Number(a.nativeOffset || 0) - Number(b.nativeOffset || 0)
                    || Number(a.nativePart || 0) - Number(b.nativePart || 0)
            );
            if (messages.length > MAX_MESSAGES && !older && entry.loaded) {
                entry.limited = true;
                entry.note = [windowNote(entry), ...new Set(data.warnings || [])].filter(Boolean).join(' ');
                return;
            }
            const omitted = Math.max(0, messages.length - MAX_MESSAGES);
            entry.messages = older ? messages.slice(0, MAX_MESSAGES) : messages.slice(-MAX_MESSAGES);
            entry.limited = messages.length >= MAX_MESSAGES;
            if (older || !entry.loaded) entry.before = data.nextBefore || '';
            entry.loaded = true;
            if (!older) entry.loadedRevision = revision;
            const warnings = [...new Set(data.warnings || [])];
            if (entry.messages.some(m => m.previewTruncated)) {
                warnings.push('Some long records are truncated in this preview.');
            }
            entry.note = [entry.limited ? windowNote(entry, omitted, older) : '', ...warnings].filter(Boolean).join(' ');
        } catch (error) {
            if (owned(state) && error.name !== 'AbortError') {
                entry.error = true;
                entry.note = error.message || 'Unable to load transcript.';
            }
        } finally {
            state.controller.signal.removeEventListener('abort', abort);
            entry.loading = false;
            if (owned(state) && modalOpen && selectedId === id) renderModal();
        }
    }

    function renderModal() {
        const overlay = document.getElementById('antigravity-subagents-overlay');
        const body = document.getElementById('agy-subagents-modal-body');
        const title = document.getElementById('agy-subagents-modal-title');
        const subtitle = document.getElementById('agy-subagents-modal-subtitle');
        const backBtn = document.getElementById('agy-subagents-back');
        if (!overlay || !body) return;

        const items = getItems();
        if (!items.length) {
            title.textContent = 'Subagents';
            subtitle.textContent = 'No subagents recorded for this session';
            if (backBtn) backBtn.hidden = true;
            body.innerHTML = '<p class="agy-subagents-empty">No subagents have run in this session yet.</p>';
            return;
        }

        const activeItem = selectedId ? items.find(i => i.id === selectedId) : null;
        if (!activeItem) {
            selectedId = null;
            title.textContent = `Subagents (${items.length})`;
            const runningCount = items.filter(i => i.phase === 'running').length;
            subtitle.textContent = runningCount > 0 ? `${runningCount} running` : 'Read-only transcript viewer';
            if (backBtn) backBtn.hidden = true;

            body.innerHTML = `<div class="agy-subagents-modal-list">${items.map(item => {
                const time = formatTime(item.lastActivityAt || item.createdAtMs || item.createdAt);
                return `<button type="button" class="agy-subagents-list-row" data-agy-subagent-select="${escapeHtml(item.id)}">
                    <div class="agy-subagents-row-main">
                        <div class="agy-subagents-row-title">
                            <strong>${escapeHtml(item.name || 'Subagent')}</strong>
                            ${item.role ? `<span class="agy-subagent-role-badge">${escapeHtml(item.role)}</span>` : ''}
                        </div>
                        ${item.taskSummary ? `<p class="agy-subagents-row-summary">${escapeHtml(item.taskSummary)}</p>` : ''}
                        ${time ? `<small class="agy-subagents-row-time">${escapeHtml(time)}</small>` : ''}
                    </div>
                    <span class="agy-subagent-phase-pill ${escapeHtml(item.phase)}">${item.phase === 'running' ? '<span class="agy-subagent-spinner" aria-hidden="true"></span>' : ''}${escapeHtml(item.phaseLabel)}</span>
                </button>`;
            }).join('')}</div>`;
            return;
        }

        const entry = ensureTranscript(current, activeItem);
        title.textContent = activeItem.name || 'Subagent';
        subtitle.textContent = [activeItem.role, activeItem.phaseLabel].filter(Boolean).join(' · ');
        if (backBtn) backBtn.hidden = items.length <= 1;

        const prevScrollTop = body.scrollTop;
        const atBottom = body.scrollHeight - prevScrollTop - body.clientHeight < 48;
        const time = formatTime(activeItem.lastActivityAt || activeItem.createdAtMs || activeItem.createdAt);

        const existingDetail = body.querySelector(`[data-agy-subagent-detail="${CSS.escape(activeItem.id)}"]`);
        if (!existingDetail) {
            body.innerHTML = `<div class="agy-subagent-detail" data-agy-subagent-detail="${escapeHtml(activeItem.id)}">
                <div class="agy-subagent-detail-meta">
                    <div class="agy-subagent-detail-badges">
                        <span class="agy-subagent-phase-pill ${escapeHtml(activeItem.phase)}">${activeItem.phase === 'running' ? '<span class="agy-subagent-spinner" aria-hidden="true"></span>' : ''}${escapeHtml(activeItem.phaseLabel)}</span>
                        ${activeItem.role ? `<span class="agy-subagent-role-badge">${escapeHtml(activeItem.role)}</span>` : ''}
                        ${time ? `<span class="agy-subagent-meta-time">${escapeHtml(time)}</span>` : ''}
                    </div>
                    ${activeItem.taskSummary ? `<p class="agy-subagent-detail-task">${escapeHtml(activeItem.taskSummary)}</p>` : ''}
                    <div class="agy-subagent-detail-actions">
                        <button type="button" class="small-btn" data-agy-subagent-before${entry.before ? '' : ' hidden'}${entry.loading ? ' disabled' : ''}>Load earlier</button>
                        <button type="button" class="small-btn" data-agy-subagent-refresh${entry.loading ? ' disabled' : ''}>Refresh</button>
                    </div>
                    <p class="agy-subagent-detail-note${entry.error ? ' error' : ''}" role="status"${entry.note ? '' : ' hidden'}>${escapeHtml(entry.note)}</p>
                </div>
                <div class="agy-subagent-detail-transcript"></div>
            </div>`;
        } else {
            const badges = existingDetail.querySelector('.agy-subagent-detail-badges');
            if (badges) {
                badges.innerHTML = `<span class="agy-subagent-phase-pill ${escapeHtml(activeItem.phase)}">${activeItem.phase === 'running' ? '<span class="agy-subagent-spinner" aria-hidden="true"></span>' : ''}${escapeHtml(activeItem.phaseLabel)}</span>${activeItem.role ? `<span class="agy-subagent-role-badge">${escapeHtml(activeItem.role)}</span>` : ''}${time ? `<span class="agy-subagent-meta-time">${escapeHtml(time)}</span>` : ''}`;
            }
            const beforeBtn = existingDetail.querySelector('[data-agy-subagent-before]');
            if (beforeBtn) { beforeBtn.hidden = !entry.before; beforeBtn.disabled = entry.loading; }
            const refreshBtn = existingDetail.querySelector('[data-agy-subagent-refresh]');
            if (refreshBtn) refreshBtn.disabled = entry.loading;
            const noteEl = existingDetail.querySelector('.agy-subagent-detail-note');
            if (noteEl) {
                noteEl.textContent = entry.note || '';
                noteEl.classList.toggle('error', Boolean(entry.error));
                noteEl.hidden = !entry.note;
            }
        }

        const transcriptHost = body.querySelector('.agy-subagent-detail-transcript');
        if (transcriptHost) {
            if (!entry.hasTranscript) {
                transcriptHost.innerHTML = '<div class="codex-message event">Transcript is not available on this host.</div>';
            } else if (!entry.loaded && entry.loading) {
                transcriptHost.innerHTML = '<div class="codex-message event">Loading transcript…</div>';
            } else {
                const template = document.createElement('template');
                template.innerHTML = entry.messages.length
                    ? buildAntigravityConversationHtml(entry.messages, [], { status: 'idle', threadId: activeItem.id }, { sessionId: current.session })
                    : '<div class="codex-message event">No messages recorded yet.</div>';
                const next = template.content.firstElementChild;
                if (transcriptHost.firstElementChild) syncAntigravityDom(transcriptHost.firstElementChild, next);
                else transcriptHost.appendChild(next);
                gladMarkdownRich.renderDiagrams(transcriptHost);
                window.gladMarkdownHighlight?.highlightContainer(transcriptHost);
            }
        }

        if (existingDetail) {
            body.scrollTop = atBottom ? body.scrollHeight : prevScrollTop;
        } else {
            body.scrollTop = 0;
        }
    }

    function openModal(subagentId = null) {
        const overlay = document.getElementById('antigravity-subagents-overlay');
        if (!overlay || !isAntigravitySession()) return;
        modalOpen = true;
        const items = getItems();
        if (subagentId) {
            selectedId = subagentId;
        } else if (items.length === 1) {
            selectedId = items[0].id;
        } else {
            selectedId = null;
        }
        overlay.classList.add('active');
        renderModal();
        if (current && selectedId) {
            const item = current.items.find(i => i.id === selectedId);
            if (item) {
                const entry = ensureTranscript(current, item);
                if (entry.hasTranscript && (!entry.loaded || entry.loadedRevision !== entry.revision)) {
                    void loadTranscript(current, selectedId);
                }
            }
        }
        if (current) {
            if (!current.busy) {
                stopTimer(current);
                void poll(current);
            } else {
                scheduleNextPoll(current);
            }
        }
    }

    function showList() {
        if (!modalOpen) return;
        selectedId = null;
        renderModal();
    }

    function closeModal() {
        const overlay = document.getElementById('antigravity-subagents-overlay');
        modalOpen = false;
        selectedId = null;
        if (overlay) overlay.classList.remove('active');
        if (current) {
            for (const entry of current.transcripts.values()) entry.controller?.abort();
            if (!shouldPoll(current)) stopTimer(current);
        }
    }

    function itemsSignature(items, warnings) {
        return JSON.stringify({
            warnings: warnings || [],
            items: (items || []).map(item => ({
                id: item.id,
                name: item.name,
                role: item.role,
                phase: normalizePhase(item),
                taskSummary: item.taskSummary,
                parentToolCallId: item.parentToolCallId,
                turnId: item.turnId,
                spawnStepIndex: item.spawnStepIndex,
                createdAt: item.createdAtMs || item.createdAt || 0,
                lastActivityAt: item.lastActivityAt || 0,
                revision: item.revision || '',
                hasTranscript: item.hasTranscript !== false
            }))
        });
    }

    async function poll(state) {
        if (!owned(state) || state.busy) return;
        state.busy = true;
        try {
            const data = await request(state);
            if (!data) return;
            const nextItems = Array.isArray(data.items) ? data.items : [];
            const nextRevision = String(data.revision || '');
            const nextWarnings = Array.isArray(data.warnings) ? data.warnings : [];
            const nextSig = itemsSignature(nextItems, nextWarnings);
            const changed = !state.initialized || (nextRevision ? nextRevision !== state.revision : nextSig !== state.signature) || nextSig !== state.signature;

            state.initialized = true;
            state.items = nextItems;
            state.revision = nextRevision;
            state.warnings = nextWarnings;
            state.signature = nextSig;

            const known = new Set(nextItems.map(i => i.id));
            for (const [id, entry] of state.transcripts) {
                if (!known.has(id)) {
                    entry.controller?.abort();
                    state.transcripts.delete(id);
                }
            }
            for (const item of nextItems) {
                const entry = ensureTranscript(state, item);
                if (modalOpen && selectedId === item.id && entry.hasTranscript && entry.loadedRevision !== entry.revision) {
                    void loadTranscript(state, item.id);
                }
            }

            if (changed) {
                syncToolbarButton();
                if (typeof renderAntigravityAttention === 'function') renderAntigravityAttention();
                if (typeof renderAntigravityChat === 'function') renderAntigravityChat();
                if (modalOpen) renderModal();
            }
        } catch (error) {
            if (owned(state) && error.name !== 'AbortError' && modalOpen && selectedId) {
                const entry = state.transcripts.get(selectedId);
                if (entry) {
                    entry.error = true;
                    entry.note = 'Subagent index is temporarily unavailable. Refresh to retry.';
                    renderModal();
                }
            }
        } finally {
            state.busy = false;
            scheduleNextPoll(state);
        }
    }

    function sync() {
        const parent = parentId();
        if (!visible()) {
            if (document.hidden || !isAntigravitySession() || !view.classList.contains('active') || chat.style.display === 'none') {
                reset();
            } else {
                stopTimer(current);
            }
            return;
        }
        if (!uuid.test(parent)) {
            if (current) reset();
            return;
        }
        if (current?.session !== activeSessionId || current?.parent !== parent) {
            reset();
            const state = {
                session: activeSessionId,
                parent,
                controller: new AbortController(),
                timer: null,
                busy: false,
                initialized: false,
                items: [],
                warnings: [],
                transcripts: new Map(),
                revision: '',
                signature: ''
            };
            current = state;
            void poll(state);
        } else {
            syncToolbarButton();
            if (shouldPoll(current) && !current.timer && !current.busy) {
                scheduleNextPoll(current);
            } else if (!shouldPoll(current)) {
                stopTimer(current);
            }
        }
    }

    function refresh() {
        sync();
        if (current && !current.busy) {
            stopTimer(current);
            void poll(current);
        }
    }

    document.addEventListener('click', event => {
        const openTrigger = event.target.closest?.('[data-agy-open-subagent]');
        if (openTrigger && isAntigravitySession()) {
            event.preventDefault();
            event.stopPropagation();
            openModal(openTrigger.dataset.agyOpenSubagent || null);
            return;
        }
        const selectRow = event.target.closest?.('[data-agy-subagent-select]');
        if (selectRow && modalOpen && current) {
            selectedId = selectRow.dataset.agySubagentSelect;
            renderModal();
            const item = current.items.find(i => i.id === selectedId);
            if (item) {
                const entry = ensureTranscript(current, item);
                if (entry.hasTranscript && (!entry.loaded || entry.loadedRevision !== entry.revision)) {
                    void loadTranscript(current, selectedId);
                }
            }
            return;
        }
        if (event.target.closest?.('[data-agy-subagent-before]') && modalOpen && current && selectedId) {
            void loadTranscript(current, selectedId, true);
            return;
        }
        if (event.target.closest?.('[data-agy-subagent-refresh]') && modalOpen && current && selectedId) {
            const entry = current.transcripts.get(selectedId);
            if (entry && !entry.loading) {
                entry.messages = [];
                entry.before = '';
                entry.loaded = false;
                entry.limited = false;
                void loadTranscript(current, selectedId);
            }
        }
    });

    document.addEventListener('visibilitychange', sync);
    document.addEventListener('glad:view-visible', refresh);
    document.addEventListener('glad:view-hidden', () => stopTimer(current));
    window.addEventListener('pagehide', reset);
    new MutationObserver(sync).observe(chat, { attributes: true, attributeFilter: ['style'] });
    new MutationObserver(sync).observe(view, { attributes: true, attributeFilter: ['class'] });

    window.gladAntigravitySubagents = Object.freeze({
        sync,
        reset,
        refresh,
        getItems,
        getRunningCount,
        openModal,
        closeModal,
        showList,
        isModalOpen: () => modalOpen
    });
})();
