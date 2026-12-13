// Lobby History View: browse local CLI conversation histories by CLI & date,
// preview messages, and continuously restore multiple sessions without leaving the view.
(() => {
    const LOBBY_HISTORY_TOOLS = [
        { key: 'claude-code', label: 'Claude' },
        { key: 'codex', label: 'Codex' },
        { key: 'antigravity', label: 'Antigravity' }
    ];

    const state = {
        initialized: false,
        toolsLoaded: false,
        toolInfo: new Map(),
        selectedTool: null,
        scope: 'cwd',
        datePreset: 'all',
        specificDate: '',
        searchQuery: '',
        restoredCount: 0,
        items: [],
        itemsByKey: new Map(),
        hasMore: false,
        nextCursor: '',
        nextOffset: -1,
        seenCursors: new Set(),
        loading: false,
        loadingMore: false,
        error: '',
        toolInstalled: true,
        listRequest: null,
        listSequence: 0,
        previewRequest: null,
        expandedPreviewKey: null,
        previews: new Map(),
        restoreStates: new Map(),
        collapsedGroups: new Set(),
        previousDesktopWorkspaceActive: false,
        searchTimer: null
    };

    function itemKey(toolKey, id) {
        return `${toolKey || ''}:${id || ''}`;
    }

    function toolLabelFor(toolKey) {
        const found = LOBBY_HISTORY_TOOLS.find(tool => tool.key === toolKey);
        return found ? found.label : (toolKey || 'CLI');
    }

    function isViewActive() {
        return Boolean(document.getElementById('lobby-history-view')?.classList.contains('active'));
    }

    function syncHistoryButtonState(active) {
        const button = document.getElementById('history-sessions-button');
        if (!button) return;
        button.classList.toggle('active', Boolean(active));
        button.setAttribute('aria-pressed', String(Boolean(active)));
    }

    function syncRestoredBadge() {
        const badge = document.getElementById('lobby-history-restored-badge');
        if (!badge) return;
        if (state.restoredCount > 0) {
            badge.textContent = `Restored ${state.restoredCount}`;
            badge.hidden = false;
        } else {
            badge.textContent = '';
            badge.hidden = true;
        }
    }

    function syncRefreshButton() {
        const button = document.getElementById('lobby-history-refresh-btn');
        if (!button) return;
        const busy = state.loading || state.loadingMore;
        button.classList.toggle('loading', busy);
        button.disabled = state.loading;
    }

    function toLocalDateKey(value) {
        if (!value) return '';
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    function dateKeyDaysAgo(days) {
        const date = new Date();
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - days);
        return toLocalDateKey(date);
    }

    function resolveItemDateKey(item) {
        if (typeof item?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dateKey.trim())) {
            return item.dateKey.trim();
        }
        return toLocalDateKey(item?.updatedAt || item?.createdAt) || 'unknown';
    }

    function formatItemTime(item) {
        const raw = item?.updatedAt || item?.createdAt;
        if (!raw) return '--:--';
        const date = new Date(raw);
        if (Number.isNaN(date.getTime())) return '--:--';
        return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }

    function formatDateGroupLabel(dateKey) {
        if (!dateKey || dateKey === 'unknown') return 'Unknown date';
        const today = dateKeyDaysAgo(0);
        const yesterday = dateKeyDaysAgo(1);
        if (dateKey === today) return `Today · ${dateKey}`;
        if (dateKey === yesterday) return `Yesterday · ${dateKey}`;
        return dateKey;
    }

    function effectiveRestoreState(item) {
        const key = itemKey(item.toolKey || state.selectedTool, item.id);
        const tracked = state.restoreStates.get(key);
        if (tracked) return tracked;
        if (item.activeSessionId) return { status: 'alreadyOpen', sessionId: item.activeSessionId };
        return { status: 'idle' };
    }

    async function fetchHistoryJSON(url, options = {}, timeout = 30000) {
        const externalSignal = options.signal;
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            let data = null;
            try {
                data = await response.json();
            } catch (_) {
                data = null;
            }
            if (!response.ok || (data && data.success === false)) {
                const message = data?.error || `Request failed (HTTP ${response.status})`;
                throw new Error(message);
            }
            return data || {};
        } catch (error) {
            if (error?.name === 'AbortError') {
                if (externalSignal?.aborted) throw error;
                throw new Error(`Request timed out (${Math.round(timeout / 1000)}s). Please retry.`);
            }
            throw error;
        } finally {
            clearTimeout(timer);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }

    function cancelLobbyHistoryRequests() {
        clearTimeout(state.searchTimer);
        state.searchTimer = null;
        state.listSequence++;
        if (state.listRequest) {
            state.listRequest.abort();
            state.listRequest = null;
        }
        if (state.previewRequest) {
            state.previewRequest.abort();
            state.previewRequest = null;
        }
        state.loading = false;
        state.loadingMore = false;
        syncRefreshButton();
    }

    function cleanupLobbyHistoryView() {
        cancelLobbyHistoryRequests();
        syncHistoryButtonState(false);
        document.getElementById('lobby-history-view')?.classList.remove('active');
    }

    function renderToolTabs() {
        const container = document.getElementById('lobby-history-tool-tabs');
        if (!container) return;
        container.innerHTML = LOBBY_HISTORY_TOOLS.map(tool => {
            const info = state.toolInfo.get(tool.key);
            const knownUninstalled = state.toolsLoaded && info && info.installed === false;
            const active = state.selectedTool === tool.key;
            return `<button type="button" role="tab" class="lobby-history-tool-tab${active ? ' active' : ''}${knownUninstalled ? ' uninstalled' : ''}" data-history-tool="${escapeHtml(tool.key)}" aria-selected="${active}"${knownUninstalled ? ' disabled aria-disabled="true" title="Not installed"' : ''}>
                <span class="lobby-history-tool-tab-name">${escapeHtml(tool.label)}</span>
                ${knownUninstalled ? '<span class="lobby-history-tool-tag">Not installed</span>' : ''}
            </button>`;
        }).join('');
    }

    function syncFilterControls() {
        document.querySelectorAll('.lobby-history-chip[data-date-preset]').forEach(button => {
            const active = !state.specificDate && button.dataset.datePreset === state.datePreset;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        const dateInput = document.getElementById('lobby-history-date-input');
        const dateClear = document.getElementById('lobby-history-date-clear');
        if (dateInput) {
            if (dateInput.value !== state.specificDate) dateInput.value = state.specificDate;
            dateInput.classList.toggle('active', Boolean(state.specificDate));
        }
        if (dateClear) dateClear.hidden = !state.specificDate;
        const scopeCheckbox = document.getElementById('lobby-history-scope-all');
        if (scopeCheckbox) scopeCheckbox.checked = state.scope === 'all';
        const searchInput = document.getElementById('lobby-history-search');
        if (searchInput && document.activeElement !== searchInput && searchInput.value !== state.searchQuery) {
            searchInput.value = state.searchQuery;
        }
    }

    function matchesDateFilter(dateKey) {
        if (state.specificDate) return dateKey === state.specificDate;
        if (state.datePreset === 'all') return true;
        if (!dateKey || dateKey === 'unknown') return false;
        if (state.datePreset === 'today') return dateKey === dateKeyDaysAgo(0);
        if (state.datePreset === '7d') return dateKey >= dateKeyDaysAgo(6);
        if (state.datePreset === '30d') return dateKey >= dateKeyDaysAgo(29);
        return true;
    }

    function matchesSearchFilter(item) {
        const q = state.searchQuery.trim().toLowerCase();
        if (!q) return true;
        const haystack = [item.title, item.preview, item.cwd, item.branch, item.id]
            .filter(Boolean)
            .join('\n')
            .toLowerCase();
        return haystack.includes(q);
    }

    function restoreButtonMeta(restoreState) {
        switch (restoreState.status) {
            case 'restoring':
                return { label: 'Restoring…', className: 'restoring', disabled: true };
            case 'restored':
                return { label: 'Restored ✓', className: 'restored', disabled: true };
            case 'alreadyOpen':
                return { label: 'Open', className: 'already-open', disabled: true };
            case 'error':
                return { label: 'Retry', className: 'error', disabled: false };
            default:
                return { label: 'Restore', className: '', disabled: false };
        }
    }

    function renderPreviewDrawer(item, key) {
        const preview = state.previews.get(key) || { loading: true, error: '', messages: [] };
        const toolLabel = item.toolLabel || toolLabelFor(item.toolKey || state.selectedTool);
        let body = '';
        if (preview.loading) {
            body = '<div class="lobby-history-preview-state">Loading conversation preview…</div>';
        } else if (preview.error) {
            body = `<div class="lobby-history-preview-state error" role="alert">${escapeHtml(preview.error)} <button type="button" class="small-btn" data-history-preview-retry="${escapeHtml(key)}">Retry</button></div>`;
        } else if (!preview.messages || !preview.messages.length) {
            body = '<div class="lobby-history-preview-state">No text messages available to preview.</div>';
        } else {
            body = `<div class="lobby-history-preview-messages">${preview.messages.map(msg => {
                const isUser = msg.kind === 'user';
                return `<div class="lobby-history-preview-msg${isUser ? ' user' : ''}">
                    <span class="lobby-history-preview-role">${isUser ? 'You' : escapeHtml(toolLabel)}</span>
                    <div class="lobby-history-preview-text">${escapeHtml(msg.text || '')}</div>
                </div>`;
            }).join('')}</div>`;
        }
        return `<div class="lobby-history-preview-panel">
            <div class="lobby-history-preview-meta">ID: ${escapeHtml(item.id)}${item.cwd ? `<br>Folder: ${escapeHtml(item.cwd)}` : ''}</div>
            ${body}
        </div>`;
    }

    function renderCard(item) {
        const toolKey = item.toolKey || state.selectedTool;
        const key = itemKey(toolKey, item.id);
        const restoreState = effectiveRestoreState(item);
        const btn = restoreButtonMeta(restoreState);
        const title = String(item.title || item.preview || item.id || 'Untitled session').trim();
        const previewText = String(item.preview || '').trim();
        const showSubtitle = Boolean(previewText && previewText !== title);
        const timeText = formatItemTime(item);
        const expanded = state.expandedPreviewKey === key;
        const cardStateClass = restoreState.status === 'restored'
            ? ' state-restored'
            : restoreState.status === 'alreadyOpen'
                ? ' state-already-open'
                : restoreState.status === 'error'
                    ? ' state-error'
                    : '';

        return `<article class="lobby-history-card clickable${expanded ? ' expanded' : ''}${cardStateClass}" data-history-card-key="${escapeHtml(key)}">
            <div class="lobby-history-card-main">
                <div class="lobby-history-card-info">
                    <div class="lobby-history-card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
                    ${showSubtitle ? `<div class="lobby-history-card-preview">${escapeHtml(previewText)}</div>` : ''}
                    <div class="lobby-history-card-meta">
                        <span class="lobby-history-meta-time">${escapeHtml(timeText)}</span>
                        ${item.branch ? `<span class="lobby-history-meta-branch" title="${escapeHtml(item.branch)}">${escapeHtml(item.branch)}</span>` : ''}
                        ${item.cwd ? `<span class="lobby-history-meta-cwd" title="${escapeHtml(item.cwd)}">${escapeHtml(item.cwd)}</span>` : ''}
                    </div>
                    <div class="lobby-history-card-error" data-history-error-for="${escapeHtml(key)}"${restoreState.status === 'error' && restoreState.error ? '' : ' hidden'}>${restoreState.status === 'error' ? escapeHtml(restoreState.error || 'Restore failed') : ''}</div>
                </div>
                <div class="lobby-history-card-actions">
                    <button type="button" class="lobby-history-preview-btn${expanded ? ' expanded' : ''}" data-history-preview-key="${escapeHtml(key)}" aria-expanded="${expanded}">${expanded ? 'Collapse' : 'Preview'}</button>
                    <button type="button" class="lobby-history-restore-btn${btn.className ? ' ' + btn.className : ''}" data-history-restore-key="${escapeHtml(key)}"${btn.disabled ? ' disabled' : ''}>${escapeHtml(btn.label)}</button>
                </div>
            </div>
            ${expanded ? renderPreviewDrawer(item, key) : ''}
        </article>`;
    }

    function updateCardRestoreUI(key) {
        const card = document.querySelector(`.lobby-history-card[data-history-card-key="${CSS.escape(key)}"]`);
        if (!card) return;
        const item = state.itemsByKey.get(key);
        if (!item) return;
        const restoreState = effectiveRestoreState(item);
        const btnMeta = restoreButtonMeta(restoreState);

        card.classList.add('clickable');
        card.classList.toggle('state-restored', restoreState.status === 'restored');
        card.classList.toggle('state-already-open', restoreState.status === 'alreadyOpen');
        card.classList.toggle('state-error', restoreState.status === 'error');

        const button = card.querySelector('.lobby-history-restore-btn');
        if (button) {
            button.className = `lobby-history-restore-btn${btnMeta.className ? ' ' + btnMeta.className : ''}`;
            button.textContent = btnMeta.label;
            button.disabled = btnMeta.disabled;
        }

        const errorEl = card.querySelector('.lobby-history-card-error');
        if (errorEl) {
            if (restoreState.status === 'error' && restoreState.error) {
                errorEl.textContent = restoreState.error;
                errorEl.hidden = false;
            } else {
                errorEl.textContent = '';
                errorEl.hidden = true;
            }
        }
    }

    function renderList() {
        const statusEl = document.getElementById('lobby-history-status');
        const listEl = document.getElementById('lobby-history-list');
        const footerEl = document.getElementById('lobby-history-footer');
        if (!statusEl || !listEl || !footerEl) return;

        syncRefreshButton();
        syncRestoredBadge();

        if (state.error) {
            statusEl.className = 'lobby-history-status error';
            statusEl.innerHTML = `<span>${escapeHtml(state.error)}</span><button type="button" class="small-btn" data-history-retry>Retry</button>`;
            statusEl.hidden = false;
        } else if (state.loading && !state.items.length) {
            statusEl.className = 'lobby-history-status';
            statusEl.innerHTML = '<span>Loading session history…</span>';
            statusEl.hidden = false;
        } else {
            statusEl.hidden = true;
            statusEl.innerHTML = '';
        }

        if (!state.toolInstalled && !state.loading) {
            listEl.innerHTML = `<div class="lobby-history-empty"><strong>${escapeHtml(toolLabelFor(state.selectedTool))} is not installed</strong>Install it and reopen, or switch to another installed CLI.</div>`;
            footerEl.hidden = true;
            return;
        }

        const filtered = state.items.filter(item => {
            const dateKey = resolveItemDateKey(item);
            return matchesDateFilter(dateKey) && matchesSearchFilter(item);
        });

        if (!filtered.length) {
            if (state.loading) {
                listEl.innerHTML = '';
            } else if (state.items.length > 0) {
                listEl.innerHTML = `<div class="lobby-history-empty"><strong>No matching sessions</strong>${state.hasMore ? 'Adjust the date/search filters, or click "Load more" below to search older records.' : 'Try changing the date range, clearing the search query, or enabling "All folders".'}</div>`;
            } else if (!state.error) {
                listEl.innerHTML = `<div class="lobby-history-empty"><strong>No saved history</strong>${state.scope === 'cwd' ? 'No history found in the current working directory. Enable "All folders" to view sessions from other directories.' : 'No local session history found for this CLI.'}</div>`;
            } else {
                listEl.innerHTML = '';
            }
        } else {
            const groups = new Map();
            for (const item of filtered) {
                const dateKey = resolveItemDateKey(item);
                if (!groups.has(dateKey)) groups.set(dateKey, []);
                groups.get(dateKey).push(item);
            }
            const sortedDateKeys = [...groups.keys()].sort((a, b) => {
                if (a === 'unknown') return 1;
                if (b === 'unknown') return -1;
                return b.localeCompare(a);
            });

            listEl.innerHTML = sortedDateKeys.map(dateKey => {
                const groupItems = groups.get(dateKey);
                const groupId = `${state.selectedTool}:${dateKey}`;
                const collapsed = state.collapsedGroups.has(groupId);
                return `<section class="lobby-history-group${collapsed ? ' collapsed' : ''}" data-date-group="${escapeHtml(groupId)}">
                    <button type="button" class="lobby-history-group-header" data-history-group-toggle="${escapeHtml(groupId)}" aria-expanded="${!collapsed}">
                        <span class="lobby-history-group-chevron" aria-hidden="true">›</span>
                        <span>${escapeHtml(formatDateGroupLabel(dateKey))}</span>
                        <span class="lobby-history-group-count">${groupItems.length}</span>
                    </button>
                    <div class="lobby-history-group-items">${groupItems.map(renderCard).join('')}</div>
                </section>`;
            }).join('');
        }

        if (state.items.length > 0 || state.hasMore) {
            const summary = filtered.length === state.items.length
                ? `Loaded ${state.items.length} session${state.items.length === 1 ? '' : 's'}`
                : `Showing ${filtered.length} of ${state.items.length} loaded sessions`;
            footerEl.innerHTML = `<span>${escapeHtml(summary)}</span>${state.hasMore
                ? `<button type="button" class="lobby-history-load-more" data-history-load-more${state.loadingMore ? ' disabled' : ''}>${state.loadingMore ? 'Loading more…' : 'Load more'}</button>`
                : ''}`;
            footerEl.hidden = false;
        } else {
            footerEl.hidden = true;
            footerEl.innerHTML = '';
        }
    }

    async function fetchToolsAvailability() {
        try {
            const response = await fetchWithTimeout('/api/tools', {}, 8000);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const tools = await response.json();
            if (Array.isArray(tools)) {
                state.toolInfo.clear();
                for (const tool of tools) {
                    if (tool && tool.key) {
                        state.toolInfo.set(tool.key, {
                            installed: tool.installed === true,
                            displayName: tool.displayName || toolLabelFor(tool.key)
                        });
                    }
                }
                state.toolsLoaded = true;
            }
        } catch (_) {
            // Silently fall back to allowing all CLI tabs if /api/tools is temporarily unavailable.
        }
        if (!state.selectedTool) {
            const firstInstalled = LOBBY_HISTORY_TOOLS.find(tool => state.toolInfo.get(tool.key)?.installed === true);
            state.selectedTool = firstInstalled ? firstInstalled.key : LOBBY_HISTORY_TOOLS[0].key;
        }
        renderToolTabs();
    }

    async function fetchHistorySessions({ append = false } = {}) {
        if (!isViewActive() || !state.selectedTool) return;
        const tool = state.selectedTool;
        const info = state.toolInfo.get(tool);
        if (state.toolsLoaded && info && info.installed === false) {
            state.toolInstalled = false;
            state.items = [];
            state.hasMore = false;
            state.loading = false;
            state.loadingMore = false;
            state.error = '';
            renderList();
            return;
        }

        if (state.listRequest) state.listRequest.abort();
        const controller = new AbortController();
        state.listRequest = controller;
        const sequence = ++state.listSequence;

        if (append) {
            state.loadingMore = true;
        } else {
            state.loading = true;
            state.loadingMore = false;
            state.items = [];
            state.hasMore = false;
            state.nextCursor = '';
            state.nextOffset = -1;
            state.seenCursors.clear();
            state.toolInstalled = true;
            state.expandedPreviewKey = null;
            if (state.previewRequest) {
                state.previewRequest.abort();
                state.previewRequest = null;
            }
        }
        state.error = '';
        renderList();

        const query = new URLSearchParams({
            tool,
            scope: state.scope,
            sort: 'updated_at',
            limit: '40'
        });
        const trimmedSearch = state.searchQuery.trim();
        if (trimmedSearch) query.set('search', trimmedSearch);
        if (append) {
            if (state.nextCursor) {
                query.set('cursor', state.nextCursor);
            } else if (typeof state.nextOffset === 'number' && state.nextOffset >= 0) {
                query.set('offset', String(state.nextOffset));
            } else {
                query.set('offset', String(state.items.length));
            }
        } else {
            query.set('offset', '0');
        }

        try {
            const data = await fetchHistoryJSON(`/api/history/sessions?${query.toString()}`, {
                signal: controller.signal
            }, 30000);
            if (sequence !== state.listSequence || !isViewActive()) return;

            if (data.installed === false) {
                state.toolInstalled = false;
                state.toolInfo.set(tool, { installed: false, displayName: toolLabelFor(tool) });
                state.items = [];
                state.hasMore = false;
                renderToolTabs();
                return;
            }
            state.toolInstalled = true;

            const incoming = Array.isArray(data.items) ? data.items : [];
            const baseItems = append ? state.items : [];
            const seenIds = new Set(baseItems.map(item => item.id));
            for (const raw of incoming) {
                if (!raw || !raw.id || seenIds.has(raw.id)) continue;
                const normalized = { ...raw, toolKey: raw.toolKey || tool };
                seenIds.add(normalized.id);
                baseItems.push(normalized);
                state.itemsByKey.set(itemKey(normalized.toolKey, normalized.id), normalized);
            }
            state.items = baseItems;

            if (append && state.nextCursor) state.seenCursors.add(state.nextCursor);
            const nextCursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
            const nextOffset = typeof data.nextOffset === 'number' ? data.nextOffset : -1;
            if (nextCursor && state.seenCursors.has(nextCursor)) {
                state.nextCursor = '';
                state.hasMore = false;
            } else {
                state.nextCursor = nextCursor;
                state.nextOffset = nextOffset;
                state.hasMore = Boolean(data.hasMore);
            }
        } catch (error) {
            if (sequence !== state.listSequence || controller.signal.aborted) return;
            state.error = error.message || 'Failed to load session history';
        } finally {
            if (sequence === state.listSequence) {
                state.loading = false;
                state.loadingMore = false;
                if (state.listRequest === controller) state.listRequest = null;
                renderList();
            }
        }
    }

    async function togglePreviewForItem(key, forceReload = false) {
        const item = state.itemsByKey.get(key);
        if (!item) return;

        if (!forceReload && state.expandedPreviewKey === key) {
            state.expandedPreviewKey = null;
            if (state.previewRequest) {
                state.previewRequest.abort();
                state.previewRequest = null;
            }
            renderList();
            return;
        }

        state.expandedPreviewKey = key;
        const cached = state.previews.get(key);
        if (!forceReload && cached && !cached.loading && !cached.error) {
            renderList();
            return;
        }

        if (state.previewRequest) state.previewRequest.abort();
        const controller = new AbortController();
        state.previewRequest = controller;
        state.previews.set(key, { loading: true, error: '', messages: [] });
        renderList();

        const query = new URLSearchParams({
            tool: item.toolKey || state.selectedTool,
            id: item.id
        });
        if (item.cwd) query.set('cwd', item.cwd);

        try {
            const data = await fetchHistoryJSON(`/api/history/preview?${query.toString()}`, {
                signal: controller.signal
            }, 25000);
            if (state.previewRequest !== controller) return;
            state.previews.set(key, {
                loading: false,
                error: '',
                messages: Array.isArray(data.messages) ? data.messages : []
            });
        } catch (error) {
            if (state.previewRequest !== controller || controller.signal.aborted) return;
            state.previews.set(key, {
                loading: false,
                error: error.message || 'Failed to load preview',
                messages: []
            });
        } finally {
            if (state.previewRequest === controller) {
                state.previewRequest = null;
                if (isViewActive()) renderList();
            }
        }
    }

    async function restoreHistoryItem(key) {
        const item = state.itemsByKey.get(key);
        if (!item) return;
        const current = effectiveRestoreState(item);
        if (current.status === 'restoring' || current.status === 'restored' || current.status === 'alreadyOpen') {
            return;
        }

        const toolKey = item.toolKey || state.selectedTool;
        const name = String(item.title || item.preview || '').trim();
        state.restoreStates.set(key, { status: 'restoring' });
        updateCardRestoreUI(key);

        try {
            const data = await fetchHistoryJSON('/api/history/restore', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    toolKey,
                    nativeId: item.id,
                    workingDirectory: item.cwd || '',
                    name
                })
            }, 35000);

            const sessionName = data.session?.name || name || item.id;
            const sessionId = data.session?.id || '';
            if (data.alreadyOpen) {
                state.restoreStates.set(key, { status: 'alreadyOpen', sessionId });
                if (typeof showAppToast === 'function') showAppToast(`"${sessionName}" is already open`);
            } else {
                state.restoreStates.set(key, { status: 'restored', sessionId });
                state.restoredCount += 1;
                syncRestoredBadge();
                if (typeof showAppToast === 'function') showAppToast(`Restored "${sessionName}"`, 'success');
            }
            updateCardRestoreUI(key);
            if (typeof refreshSessionsNow === 'function') void refreshSessionsNow();
        } catch (error) {
            const message = error.message || 'Failed to restore session';
            state.restoreStates.set(key, { status: 'error', error: message });
            updateCardRestoreUI(key);
            if (typeof showAppToast === 'function') showAppToast(`Restore failed: ${message}`, 'error');
        }
    }

    function selectTool(toolKey) {
        if (!toolKey || toolKey === state.selectedTool) return;
        const info = state.toolInfo.get(toolKey);
        if (state.toolsLoaded && info && info.installed === false) return;
        state.selectedTool = toolKey;
        renderToolTabs();
        void fetchHistorySessions({ append: false });
    }

    function bindEventsOnce() {
        if (state.initialized) return;
        state.initialized = true;

        const toolTabs = document.getElementById('lobby-history-tool-tabs');
        toolTabs?.addEventListener('click', event => {
            const button = event.target.closest('[data-history-tool]');
            if (!button || button.disabled) return;
            selectTool(button.dataset.historyTool);
        });

        document.querySelector('.lobby-history-date-presets')?.addEventListener('click', event => {
            const button = event.target.closest('[data-date-preset]');
            if (!button) return;
            state.datePreset = button.dataset.datePreset || 'all';
            state.specificDate = '';
            syncFilterControls();
            renderList();
        });

        const dateInput = document.getElementById('lobby-history-date-input');
        dateInput?.addEventListener('change', () => {
            state.specificDate = dateInput.value || '';
            syncFilterControls();
            renderList();
        });

        document.getElementById('lobby-history-date-clear')?.addEventListener('click', () => {
            state.specificDate = '';
            syncFilterControls();
            renderList();
        });

        const searchInput = document.getElementById('lobby-history-search');
        searchInput?.addEventListener('input', () => {
            state.searchQuery = searchInput.value;
            renderList();
            clearTimeout(state.searchTimer);
            state.searchTimer = setTimeout(() => {
                if (isViewActive()) void fetchHistorySessions({ append: false });
            }, 280);
        });

        const scopeCheckbox = document.getElementById('lobby-history-scope-all');
        scopeCheckbox?.addEventListener('change', () => {
            state.scope = scopeCheckbox.checked ? 'all' : 'cwd';
            void fetchHistorySessions({ append: false });
        });

        const bodyEl = document.getElementById('lobby-history-body');
        bodyEl?.addEventListener('click', event => {
            const retryBtn = event.target.closest('[data-history-retry]');
            if (retryBtn) {
                void fetchHistorySessions({ append: false });
                return;
            }
            const loadMoreBtn = event.target.closest('[data-history-load-more]');
            if (loadMoreBtn) {
                if (!state.loadingMore && state.hasMore) void fetchHistorySessions({ append: true });
                return;
            }
            const groupBtn = event.target.closest('[data-history-group-toggle]');
            if (groupBtn) {
                const groupId = groupBtn.dataset.historyGroupToggle;
                if (state.collapsedGroups.has(groupId)) state.collapsedGroups.delete(groupId);
                else state.collapsedGroups.add(groupId);
                renderList();
                return;
            }
            const previewRetryBtn = event.target.closest('[data-history-preview-retry]');
            if (previewRetryBtn) {
                event.stopPropagation();
                void togglePreviewForItem(previewRetryBtn.dataset.historyPreviewRetry, true);
                return;
            }
            const previewBtn = event.target.closest('[data-history-preview-key]');
            if (previewBtn) {
                event.stopPropagation();
                void togglePreviewForItem(previewBtn.dataset.historyPreviewKey, false);
                return;
            }
            if (event.target.closest('.lobby-history-preview-panel')) {
                return;
            }
            const restoreBtn = event.target.closest('[data-history-restore-key]');
            if (restoreBtn) {
                event.stopPropagation();
                void restoreHistoryItem(restoreBtn.dataset.historyRestoreKey);
                return;
            }
            const card = event.target.closest('[data-history-card-key]');
            if (card) {
                void togglePreviewForItem(card.dataset.historyCardKey, false);
            }
        });
    }

    async function openLobbyHistory() {
        bindEventsOnce();
        const view = document.getElementById('lobby-history-view');
        if (!view) return;

        if (!isViewActive()) {
            const workspaceActive = Boolean(
                typeof isSplitLayout === 'function' && isSplitLayout()
                && document.getElementById('desktop-workspace')?.classList.contains('active')
            );
            state.previousDesktopWorkspaceActive = workspaceActive;
            if (workspaceActive) window.gladTabs?.capture?.();
            state.restoredCount = 0;
            // Clear completed/stale states on fresh open so backend activeSessionId is authoritative;
            // keep any still-in-flight 'restoring' entries untouched.
            for (const [key, value] of state.restoreStates.entries()) {
                if (value.status !== 'restoring') {
                    state.restoreStates.delete(key);
                }
            }
        }

        if (typeof stopUsagePolling === 'function') stopUsagePolling();
        if (typeof closeUsageSourceModal === 'function') closeUsageSourceModal();
        if (typeof closeToolModal === 'function') closeToolModal();
        if (window.gladWorkspace?.isTiledMode?.() && typeof exitTiledMode === 'function') {
            exitTiledMode();
        }

        document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
        view.classList.add('active');
        syncHistoryButtonState(true);
        syncRestoredBadge();
        syncFilterControls();
        window.gladTabs?.syncSelection?.();

        renderToolTabs();
        await fetchToolsAvailability();
        if (!isViewActive()) return;
        await fetchHistorySessions({ append: false });
    }

    function closeLobbyHistory() {
        cancelLobbyHistoryRequests();
        syncHistoryButtonState(false);
        const view = document.getElementById('lobby-history-view');
        view?.classList.remove('active');

        const split = typeof isSplitLayout === 'function' && isSplitLayout();
        if (split) {
            const restoredTab = state.previousDesktopWorkspaceActive && window.gladTabs?.resumeLastTab?.();
            state.previousDesktopWorkspaceActive = false;
            if (!restoredTab) {
                document.querySelectorAll('#detail-pane > .view').forEach(v => v.classList.remove('active'));
                document.getElementById('lobby-view')?.classList.add('active');
            }
        } else {
            state.previousDesktopWorkspaceActive = false;
            document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
            document.getElementById('lobby-view')?.classList.add('active');
        }

        window.gladTabs?.syncSelection?.();
        if (typeof refreshSessionsNow === 'function') void refreshSessionsNow();
    }

    function refreshLobbyHistory() {
        if (!isViewActive()) return;
        void fetchHistorySessions({ append: false });
    }

    window.openLobbyHistory = openLobbyHistory;
    window.closeLobbyHistory = closeLobbyHistory;
    window.refreshLobbyHistory = refreshLobbyHistory;
    window.cleanupLobbyHistoryView = cleanupLobbyHistoryView;
})();
