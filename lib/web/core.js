        let currentSocket = null, term = null, fitAddon = null, activeSessionId = null, activeToolKey = null, activeSessionHydrated = false;
        let appConfig = null;
        let startupRestorePollTimer = null;
        let startupRestoreActive = false;
        let startupRestoreStatus = null;
        let sessionPollTimer = null;
        let sessionListRevision = 0;
        let sessionListData = null;
        let sessionListRooms = [];
        let sessionListRoomsSignature = '';
        let roomListRequestId = 0;
        let roomListSocketRevision = 0;
        let sessionGroupsOpen = false;
        const expandedSessionGroups = new Set();
        const pendingCompletionRevisions = new Map();
        const seenCompletionRevisions = new Map();
        let lobbyTab = 'sessions';
        let scheduleTools = [];
        let editingScheduleId = null;
        let editingSteps = [];
        let selectedWeekdays = [1, 2, 3, 4, 5];
        let timedSendRefreshTimer = null;
        let timedTagTimer = null;
        let editingTimedInputId = null;

        function beginRoomListRequest() {
            return { id: ++roomListRequestId, socketRevision: roomListSocketRevision };
        }

        function isCurrentRoomListRequest(request) {
            return request.id === roomListRequestId && request.socketRevision === roomListSocketRevision;
        }

        function setActionButtonLabel(button, label) {
            if (!button) return;
            const labelNode = button.querySelector('.action-label');
            if (labelNode) {
                labelNode.textContent = label;
            } else button.textContent = label;
            if (typeof refreshComposerActionTooltip === 'function') refreshComposerActionTooltip(button);
        }
        function renderSessionAttention(parts = []) {
            const strip = document.getElementById('session-status-strip');
            const rail = document.getElementById('session-attention-rail');
            if (!strip || !rail) return;
            rail.innerHTML = parts.join('');
            strip.style.display = parts.length ? 'block' : 'none';
        }
        let claudeMessages = [];
        let claudePendingPermissions = [];
        let claudeStatus = 'idle';
        let claudeRuntimeConfig = null;
        let claudePickerOpen = null;
        let claudeStatusPending = false;
        let claudePromptPanelOpen = false;
        let claudeSkillPanelOpen = false;
        let claudeCommandPanelOpen = false;
        let selectedClaudeSkill = null;
        let claudeState = {
            permissionMode: 'auto',
            model: 'default',
            effort: 'medium',
            claudeSessionId: null,
            resumeSessionId: null,
            canAbort: false,
            canCompact: true,
            compacting: false,
            pendingPermissionCount: 0,
            pendingQuestionCount: 0,
            commands: []
        };
        let claudeResumePanelOpen = false;
        let claudeForkPanelOpen = false;
        let claudeRenderFrame = null;
        let claudeApprovalJumpIndex = 0;
        function createDefaultCodexState() {
            return {
                permissionMode: 'default', sandboxMode: 'default',
                effectivePermissionMode: null, effectiveSandboxMode: null,
                model: null, effort: null, serviceTier: 'default', status: 'idle', turnId: null, canSteer: false, threadId: null,
                models: [], aborting: false, resuming: false, forking: false,
                canAbort: false, canCompact: false, compacting: false,
                activeSubagentCount: 0, activeSubagentThreadIds: []
            };
        }
        let codexMessages = [];
        let codexPendingPermissions = [];
        let codexState = createDefaultCodexState();
        let codexModelPanelOpen = false;
        let codexModelCandidate = null;
        let codexModelFastCandidate = false;
        let codexFastSwitchPending = false;
        let codexResumePanelOpen = false;
        let codexResumeInFlight = false;
        let codexForkInFlight = false;
        let codexForkPanelOpen = false;
        let codexPromptPanelOpen = false;
        let codexPromptItems = [];
        let codexPromptNextOffset = 0;
        let codexPromptHasMore = false;
        let codexPromptTotal = 0;
        let codexPromptLoading = false;
        let codexExpandedPrompts = new Set();
        let codexSkillPanelOpen = false;
        let codexSkillItems = [];
        let codexSkillLoading = false;
        let codexSkillQuery = '';
        let codexSkillError = '';
        let selectedCodexSkill = null;
        let codexRenderFrame = null;
        let codexApprovalJumpIndex = 0;
        let codexDetailRequestSeq = 0;
        let codexDetailRequests = new Map();
        let codexDetailRevisions = new Map();
        let codexDetailRefreshTimer = null;
        let codexDetailRefreshIds = new Set();
        let codexStatusPending = false;
        let codexSettingsSaveQueue = Promise.resolve(true);
        let codexSettingsRequestSequence = 0;
        const modifiers = { ctrl: false };

        function log(msg) {
            const el = document.getElementById('debug-log');
            const entry = document.createElement('div');
            entry.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
            el.appendChild(entry);
            console.log(msg);
        }

        let authRedirectInFlight = false;
        function handleAuthRequiredResponse(response) {
            if (!response || response.status !== 401 || authRedirectInFlight) return;
            const contentType = response.headers?.get?.('content-type') || '';
            if (!contentType.includes('application/json')) return;
            void response.clone().json().then(data => {
                if (data?.code === 'AUTH_REQUIRED' && !authRedirectInFlight) {
                    authRedirectInFlight = true;
                    (window.top || window).location.replace('/login');
                }
            }).catch(() => {});
        }

        async function fetchWithTimeout(url, options = {}, timeout = 5000) {
            const controller = new AbortController();
            const externalSignal = options?.signal;
            const onExternalAbort = () => controller.abort();
            if (externalSignal) {
                if (externalSignal.aborted) controller.abort();
                else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }
            const id = setTimeout(() => controller.abort(), timeout);
            try {
                const response = await fetch(url, { ...options, signal: controller.signal });
                clearTimeout(id);
                handleAuthRequiredResponse(response);
                return response;
            } catch (e) {
                clearTimeout(id);
                if (e && e.name === 'AbortError' && !externalSignal?.aborted) {
                    throw new Error(`Request timed out after ${Math.round(timeout / 1000)}s`);
                }
                throw e;
            } finally {
                if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
            }
        }

        function escapeHtml(value = '') {
            return String(value)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }

        function encodePathValue(path = '') {
            return encodeURIComponent(path).replace(/'/g, '%27');
        }

        function decodePathValue(path = '') {
            return decodeURIComponent(path);
        }

        async function copyTextToClipboard(text) {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                return;
            }
            const el = document.createElement('textarea');
            el.value = text;
            el.setAttribute('readonly', '');
            el.style.position = 'fixed';
            el.style.opacity = '0';
            document.body.appendChild(el);
            el.select();
            document.execCommand('copy');
            document.body.removeChild(el);
        }

        async function copySessionDirectory(directory, event) {
            event.stopPropagation();
            const btn = event.currentTarget;
            try {
                await copyTextToClipboard(directory);
                const oldTitle = btn.title;
                btn.title = 'Copied';
                btn.classList.add('copied');
                if (typeof showAppToast === 'function') showAppToast('Directory copied', 'success');
                setTimeout(() => {
                    btn.title = oldTitle || 'Copy directory';
                    btn.classList.remove('copied');
                }, 1200);
            } catch (e) {
                if (typeof showAppToast === 'function') showAppToast('Copy failed', 'error');
            }
        }

        function formatWeekdays(days = []) {
            const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
            return days.map(day => labels[day]).filter(Boolean).join(', ') || 'No days';
        }

        function formatDateTime(value) {
            return value ? new Date(value).toLocaleString() : 'Not scheduled';
        }

        function switchLobbyTab(tab) {
            lobbyTab = tab;
            document.getElementById('lobby-tab-sessions').classList.toggle('active', tab === 'sessions');
            document.getElementById('lobby-tab-rooms').classList.toggle('active', tab === 'rooms');
            document.getElementById('lobby-tab-schedules').classList.toggle('active', tab === 'schedules');
            document.getElementById('sessions-list').style.display = tab === 'sessions' ? '' : 'none';
            document.getElementById('schedules-list').style.display = tab === 'schedules' ? '' : 'none';
            document.getElementById('rooms-list').style.display = tab === 'rooms' ? '' : 'none';
            renderStartupRestoreBanner();
            if (tab === 'sessions') refreshSessionsNow();
            if (tab === 'schedules') loadSchedules();
            if (tab === 'rooms' && typeof loadRooms === 'function') loadRooms();
        }

        async function loadSchedules() {
            const list = document.getElementById('schedules-list');
            list.innerHTML = '<p style="color:#888; text-align:center; margin-top:50px;">Loading schedules...</p>';
            try {
                await ensureScheduleTools().catch(() => {});
                const res = await fetchWithTimeout('/api/schedules');
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const schedules = await res.json();
                if (!schedules.length) {
                    list.innerHTML = '<p style="color:#888; text-align:center; margin-top:50px;">No scheduled tasks</p>';
                    return;
                }

                let html = '';
                schedules.forEach(job => {
                    const encodedId = encodePathValue(job.id);
                    const tool = scheduleTools.find(t => t.key === job.target.toolKey);
                    const statusColor = job.lastRunStatus === 'failed' ? '#ff6b61' : job.running ? '#5ac8fa' : 'var(--text-dim)';
                    html += `<div class="schedule-card">
                        <div class="schedule-row">
                            <div style="flex:1; min-width:0;">
                                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                                    <strong>${escapeHtml(job.name)}</strong>
                                    <span style="font-size:11px; color:${job.enabled ? '#34c759' : '#8e8e93'}; border:1px solid currentColor; border-radius:10px; padding:1px 7px;">${job.enabled ? 'ON' : 'OFF'}</span>
                                </div>
                                <div class="schedule-meta">
                                    ${escapeHtml(job.schedule.time)} | ${escapeHtml(formatWeekdays(job.schedule.weekdays))}<br>
                                    ${escapeHtml(tool ? tool.displayName : job.target.toolKey)} | ${escapeHtml(job.target.workingDirectory || 'Default directory')}<br>
                                    Next: ${escapeHtml(formatDateTime(job.nextRunAt))}<br>
                                    <span style="color:${statusColor};">Last: ${escapeHtml(job.lastRunStatus || 'idle')}${job.lastRunMessage ? ' - ' + escapeHtml(job.lastRunMessage) : ''}</span>
                                </div>
                            </div>
                            <div class="schedule-actions">
                                <button class="small-btn primary" onclick="simulateSchedule(decodePathValue('${encodedId}'))">Test</button>
                                <button class="small-btn" onclick="editSchedule(decodePathValue('${encodedId}'))">Edit</button>
                                <button class="small-btn" onclick="duplicateSchedule(decodePathValue('${encodedId}'))">Copy</button>
                                <button class="small-btn" onclick="toggleSchedule(decodePathValue('${encodedId}'), ${job.enabled ? 'false' : 'true'})">${job.enabled ? 'Disable' : 'Enable'}</button>
                                <button class="small-btn danger" onclick="deleteSchedule(decodePathValue('${encodedId}'))">Delete</button>
                            </div>
                        </div>
                    </div>`;
                });
                list.innerHTML = html;
            } catch (e) {
                list.innerHTML = `<div style="color:#ff3b30; text-align:center; margin-top:50px;"><p>Failed to load: ${escapeHtml(e.message)}</p><button class="btn-retry" onclick="loadSchedules()">Retry</button></div>`;
            }
        }

        function renderSessionStatusBadge(status) {
            const value = String(status || 'idle');
            if (value === 'running' || value === 'thinking') {
                return '<span class="session-card-status running" aria-label="Running">Running</span>';
            }
            if (value === 'waiting_approval') {
                return '<span class="session-card-status attention" aria-label="Needs approval">Approval</span>';
            }
            if (value === 'waiting_input') {
                return '<span class="session-card-status attention" aria-label="Needs input">Input</span>';
            }
            if (value === 'error') {
                return '<span class="session-card-status error" aria-label="Error">Error</span>';
            }
            return '';
        }

        function renderSessionCard(session) {
            const workingDirectory = session.workingDirectory || 'Unknown directory';
            const encodedId = encodePathValue(session.id);
            const encodedName = encodePathValue(session.name);
            const encodedDir = encodePathValue(workingDirectory);
            const encodedToolKey = encodePathValue(session.toolKey || '');
            const status = String(session.status || 'idle');
            const statusBadge = renderSessionStatusBadge(status);
            const completionRevision = Number(session.completionRevision) || 0;
            const completionAckRevision = session.hasUnreadCompletion ? completionRevision : null;
            const completionSeenHere = completionRevision > 0
                && (seenCompletionRevisions.get(session.id) || 0) >= completionRevision;
            const hasUnreadCompletion = Boolean(session.hasUnreadCompletion)
                && !completionSeenHere
                && !isSessionCompletionVisible(session.id);
            const timedInputCount = Number(session.timedInputCount) || 0;
            const timerBadge = timedInputCount > 0
                ? `<span class="timer-count-badge" title="${timedInputCount} scheduled timer${timedInputCount > 1 ? 's' : ''}">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>
                    ${timedInputCount}
                </span>`
                : '';
            return `<div class="session-card${session.id === activeSessionId ? ' selected' : ''}" data-session-id="${escapeHtml(session.id)}" data-status="${escapeHtml(status)}" title="Hold for 3 seconds to reorder">
                <span class="active-session-dot" title="Current session" aria-label="Current session"></span>
                <div class="session-info">
                    <h3><span class="session-name" title="${escapeHtml(session.name)}">${escapeHtml(session.name)}</span>${hasUnreadCompletion ? '<span class="completion-dot" title="Completed while this session was not visible"></span>' : ''}${timerBadge} <button type="button" class="icon-btn session-edit-btn" title="Rename session" aria-label="Rename session" onclick="renameSession(decodePathValue('${encodedId}'), decodePathValue('${encodedName}'), event)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg></button></h3>
                    <p class="session-meta-row"><span>${escapeHtml(session.tool)}</span>${statusBadge}</p>
                    <p>${new Date(session.startTime).toLocaleTimeString()}</p>
                </div>
                <div class="session-actions">
                    ${renderServerChanSessionAction(session)}
                    <button class="btn-join" onclick="joinSession(decodePathValue('${encodedId}'), decodePathValue('${encodedName}'), decodePathValue('${encodedToolKey}'), ${completionAckRevision === null ? 'null' : completionAckRevision})">Connect</button>
                    <button type="button" class="icon-btn btn-delete session-delete-btn" title="Delete session" aria-label="Delete session" onclick="deleteSession(decodePathValue('${encodedId}'), event)"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg></button>
                </div>
                <div class="session-dir-row">
                    <button class="copy-dir-btn" title="Copy directory" onclick="copySessionDirectory(decodePathValue('${encodedDir}'), event)">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                    </button>
                    <p title="${escapeHtml(workingDirectory)}">${escapeHtml(workingDirectory)}</p>
                </div>
            </div>`;
        }

        let lastSessionListHtml = '';

        function stableSidebarRooms(rooms) {
            return [...rooms].sort((a, b) => {
                const diff = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
                return diff !== 0 ? diff : String(a.id || '').localeCompare(String(b.id || ''));
            });
        }

        function orderedGroupMembers(room, sessions) {
            const roomOrder = new Map((room.sessionIds || []).map((id, index) => [id, index]));
            const members = sessions.filter(session => roomOrder.has(session.id));
            const hasCustom = typeof window.gladSessionOrder?.hasCustomOrder === 'function';
            if (hasCustom && members.some(session => window.gladSessionOrder.hasCustomOrder(session.id))) {
                return members;
            }
            return [...members].sort((a, b) => (roomOrder.get(a.id) ?? 0) - (roomOrder.get(b.id) ?? 0));
        }

        function renderSessionList(sessions) {
            sessionListData = sessions;
            const orderedRooms = stableSidebarRooms(sessionListRooms);
            const liveStatuses = new Map();
            for (const room of orderedRooms) {
                for (const [id, status] of Object.entries(room.sessionStatuses || {})) {
                    if (status) liveStatuses.set(id, status);
                }
            }
            const hydratedSessions = liveStatuses.size
                ? sessions.map(session => liveStatuses.has(session.id) ? { ...session, status: liveStatuses.get(session.id) } : session)
                : sessions;
            const byId = new Map(hydratedSessions.map(session => [session.id, session]));
            const groupedIds = new Set(orderedRooms.flatMap(room => room.sessionIds || []).filter(id => byId.has(id)));
            const standalone = hydratedSessions.filter(session => !groupedIds.has(session.id));
            const groupSessions = hydratedSessions.filter(session => groupedIds.has(session.id));
            const groups = orderedRooms.map(room => {
                const members = orderedGroupMembers(room, hydratedSessions);
                const open = expandedSessionGroups.has(room.id);
                const encodedId = encodePathValue(room.id);
                return `<section class="session-group" data-room-id="${escapeHtml(room.id)}">
                    <div class="session-group-heading"><button type="button" class="session-group-toggle" aria-expanded="${open}" onclick="toggleSessionGroup(decodePathValue('${encodedId}'))"><span class="session-group-chevron${open ? ' expanded' : ''}" aria-hidden="true">›</span><span class="session-group-meta"><strong title="${escapeHtml(room.name || 'Group')}">${escapeHtml(room.name || 'Group')}</strong><span class="session-group-sub"><span>${members.length} sessions</span>${renderSessionGroupSignals([room], members)}</span></span></button><button type="button" class="small-btn primary" onclick="openRoom(decodePathValue('${encodedId}'))">Connect</button></div>
                    <div class="session-group-sessions"${open ? '' : ' hidden'}>${members.length ? members.map(renderSessionCard).join('') : '<p class="session-group-empty">No live sessions</p>'}</div>
                </section>`;
            }).join('');
            const bar = orderedRooms.length ? `<section id="session-groups-bar" class="session-groups-bar">
                <button id="session-groups-toggle" type="button" class="session-groups-toggle" aria-expanded="${sessionGroupsOpen}" aria-controls="session-groups-content" onclick="toggleSessionGroups()"><span class="session-group-chevron${sessionGroupsOpen ? ' expanded' : ''}" aria-hidden="true">›</span><span class="session-group-meta"><strong>Groups</strong><span class="session-group-sub"><span>${orderedRooms.length} groups · ${groupedIds.size} sessions</span>${renderSessionGroupSignals(orderedRooms, groupSessions)}</span></span></button>
                <div id="session-groups-content"${sessionGroupsOpen ? '' : ' hidden'}>${groups}</div>
            </section>` : '';
            const nextHtml = (standalone.length
                ? `<div class="session-standalone-list">${standalone.map(renderSessionCard).join('')}</div>`
                : hydratedSessions.length ? '' : '<p class="session-group-empty">No active sessions</p>') + bar;
            const listEl = document.getElementById('sessions-list');
            if (listEl && nextHtml !== lastSessionListHtml) {
                const lobby = document.getElementById('lobby');
                const scrollTop = lobby ? lobby.scrollTop : 0;
                lastSessionListHtml = nextHtml;
                listEl.innerHTML = nextHtml;
                if (lobby) lobby.scrollTop = scrollTop;
            }
            for (const session of hydratedSessions) window.gladTabs?.update('session', session.id, {
                name: session.name, status: session.status, unread: session.hasUnreadCompletion && !isSessionCompletionVisible(session.id)
            });
            window.gladTabs?.syncSelection();
        }

        function renderSessionGroupSignals(rooms, sessions) {
            const signals = [];
            const statuses = [...rooms, ...sessions].map(item => item.status);
            if (statuses.some(status => status === 'waiting_approval' || status === 'waiting_input')) signals.push('<span class="session-group-signal attention">Needs attention</span>');
            else if (statuses.some(status => status === 'running' || status === 'thinking')) signals.push('<span class="session-group-signal running">Running</span>');
            const unread = sessions.some(session => session.hasUnreadCompletion && !isSessionCompletionVisible(session.id)
                && (seenCompletionRevisions.get(session.id) || 0) < Number(session.completionRevision))
                || rooms.some(room => room.hasUnreadCompletion && !roomCompletionVisible(room.id)
                    && (roomSeenCompletions.get(room.id) || 0) < Number(room.completionRevision));
            if (unread) signals.push('<span class="session-group-signal unread">New replies</span>');
            return signals.join('');
        }

        function toggleSessionGroups() {
            sessionGroupsOpen = !sessionGroupsOpen;
            renderSessionList(sessionListData || []);
        }

        function toggleSessionGroup(id) {
            if (expandedSessionGroups.has(id)) expandedSessionGroups.delete(id);
            else expandedSessionGroups.add(id);
            renderSessionList(sessionListData || []);
        }

        function updateSessionListRooms(rooms, render = true) {
            sessionListRooms = Array.isArray(rooms) ? rooms : [];
            const signature = JSON.stringify(stableSidebarRooms(sessionListRooms).map(room => ({
                id: room.id, name: room.name, createdAt: room.createdAt, sessionIds: room.sessionIds,
                sessionStatuses: room.sessionStatuses, status: room.status,
                hasUnreadCompletion: room.hasUnreadCompletion, completionRevision: room.completionRevision
            })));
            if (signature === sessionListRoomsSignature) return;
            sessionListRoomsSignature = signature;
            if (render && sessionListData !== null) window.gladSessionOrder.requestRefresh();
        }

        async function loadSessions() {
            log('Loading sessions...');
            const list = document.getElementById('sessions-list');
            const revision = ++sessionListRevision;
            const roomRequest = beginRoomListRequest();
            try {
                if (typeof connectRoomLobbySocket === 'function') connectRoomLobbySocket();
                const [res, roomsResponse] = await Promise.all([
                    fetchWithTimeout('/api/sessions'),
                    fetchWithTimeout('/api/rooms').catch(() => null)
                ]);
                if (revision !== sessionListRevision) return;
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const data = await res.json();
                if (roomsResponse?.ok) {
                    const rooms = await roomsResponse.json();
                    if (revision !== sessionListRevision) return;
                    if (isCurrentRoomListRequest(roomRequest)) renderRooms(rooms, false);
                }
                if (revision !== sessionListRevision) return;
                if (window.gladSessionOrder.deferRefresh(data)) return;
                const sessions = window.gladSessionOrder.sort(data);
                if (window.gladWorkspace) window.gladWorkspace.refreshTiledSessionsFromList(sessions);
                renderSessionList(sessions);
            } catch (e) {
                if (revision !== sessionListRevision) return;
                if (window.gladSessionOrder.isInteracting()) return;
                lastSessionListHtml = '';
                list.innerHTML = `<div style="color:#ff3b30; text-align:center; margin-top:50px;"><p>Failed to load: ${escapeHtml(e.message)}</p><button class="btn-retry" onclick="loadSessions()">Retry</button></div>`;
            }
        }

        async function renameSession(id, oldName, e) {
            e.stopPropagation();
            const newName = prompt('Rename session', oldName);
            if (newName && newName !== oldName) {
                try {
                    const response = await fetchWithTimeout('/api/sessions/' + id, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name: newName })
                    }, 35000);
                    const data = await response.json();
                    if (!response.ok || !data.success) throw new Error(data.error || 'Rename failed');
                    applySessionName(id, data.name);
                    if (data.warning) showAppToast(data.warning, 'info');
                    refreshSessionsNow();
                } catch (e) { showAppToast('Rename failed', 'error'); }
            }
        }

        async function showToolModal(skill = null) {
            window.pendingSkillHubSkill = skill || null;
            document.getElementById('modal-overlay').style.display = 'flex';
            const list = document.getElementById('tools-list');
            const title = document.getElementById('tool-modal-title');
            const skillLabel = document.getElementById('tool-modal-skill');
            if (title) title.textContent = skill ? 'Start Skill Session' : 'Create Session';
            if (skillLabel) skillLabel.textContent = skill ? String(skill.displayName || skill.name || '') : '';
            loadAppConfig();
            try {
                const res = await fetchWithTimeout('/api/tools');
                let tools = await res.json();
                if (skill) tools = tools.filter(tool => tool.key === 'codex');

                let html = '';
                const installedCount = tools.filter(tool => tool.installed === true).length;
                if (installedCount === 0) {
                    html += `<div class="tool-empty-state" role="status">${skill
                        ? 'Codex is required to start a Skill session. Install it, then reopen this menu.'
                        : 'No supported AI CLI is installed. Install Codex or Claude, then reopen this menu.'}</div>`;
                }
                tools.forEach(t => {
                    const installed = t.installed === true;
                    const versionLabel = installed && t.version && t.version !== 'unknown' ? `v${t.version}`
                        : installed ? 'version unknown' : 'Not installed';
                    const activation = installed
                        ? ` role="button" tabindex="0" onclick='activateToolItem(event, ${JSON.stringify(t.key)}, ${JSON.stringify(t.displayName)})' onkeydown='activateToolItem(event, ${JSON.stringify(t.key)}, ${JSON.stringify(t.displayName)})'`
                        : ' role="button" tabindex="-1" aria-disabled="true"';
                    const installLink = !installed && t.website
                        ? `<a class="tool-install-link" href="${escapeHtml(t.website)}" target="_blank" rel="noreferrer" onclick="event.stopPropagation()">Install guide</a>`
                        : '';
                    html += `<div class="tool-item${installed ? '' : ' unavailable'}"${activation}>
                        <div class="tool-icon">${t.displayName[0]}</div>
                        <div class="tool-item-content">
                            <div style="font-weight:600">${t.displayName}</div>
                            <div class="tool-version">${escapeHtml(versionLabel)}</div>
                        </div>
                        ${installLink}
                    </div>`;
                });
                list.innerHTML = html;
            } catch (e) {
                list.innerHTML = `<p style="color:#ff3b30">Detection failed: ${e.message}</p>`;
            }
        }

        function activateToolItem(event, toolKey, displayName) {
            if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            createSession(toolKey, displayName);
        }

        function renderStartupRestoreBanner() {
            const banner = document.getElementById('lobby-restore-banner');
            if (!banner) return;
            const status = startupRestoreStatus;
            if (!status || status.restoring !== true || lobbyTab !== 'sessions') {
                banner.hidden = true;
                banner.innerHTML = '';
                return;
            }
            const completed = Number(status.restored ?? status.completed ?? status.done ?? status.current ?? 0);
            const total = Number(status.total ?? status.expected ?? status.count ?? 0);
            const text = Number.isFinite(total) && total > 0
                ? `Restoring previous sessions (${Math.max(0, Math.min(completed, total))}/${total})...`
                : 'Restoring previous sessions...';
            banner.innerHTML = `<span class="lobby-restore-spinner" aria-hidden="true"></span><span>${escapeHtml(text)}</span>`;
            banner.hidden = false;
        }

        function scheduleStartupRestorePoll() {
            clearTimeout(startupRestorePollTimer);
            startupRestorePollTimer = setTimeout(async () => {
                startupRestorePollTimer = null;
                await pollStartupRestoreStatus();
            }, 1500);
        }

        function applyStartupRestoreStatus(restoreStatus) {
            if (restoreStatus && typeof restoreStatus === 'object' && restoreStatus.restoring === true) {
                startupRestoreActive = true;
                startupRestoreStatus = restoreStatus;
                renderStartupRestoreBanner();
                scheduleStartupRestorePoll();
                return true;
            }
            const wasActive = startupRestoreActive;
            startupRestoreActive = false;
            startupRestoreStatus = null;
            clearTimeout(startupRestorePollTimer);
            startupRestorePollTimer = null;
            renderStartupRestoreBanner();
            if (wasActive && isLobbyVisible() && lobbyTab === 'sessions') {
                void loadSessions();
            }
            return false;
        }

        async function pollStartupRestoreStatus(initial = false) {
            if (document.documentElement.classList.contains('glad-embed')) return;
            try {
                const res = await fetchWithTimeout('/api/config', {}, 5000);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const data = await res.json();
                appConfig = data;
                const defaultCwdEl = document.getElementById('default-cwd');
                if (defaultCwdEl) defaultCwdEl.textContent = appConfig.defaultWorkingDirectory || 'Current folder';
                const stillRestoring = applyStartupRestoreStatus(data?.restoreStatus);
                if (stillRestoring && !initial && isLobbyVisible() && lobbyTab === 'sessions') {
                    void loadSessions();
                }
            } catch (_) {
                if (startupRestoreActive) {
                    scheduleStartupRestorePoll();
                }
            }
        }

        async function loadAppConfig() {
            if (appConfig) {
                document.getElementById('default-cwd').textContent = appConfig.defaultWorkingDirectory || 'Current folder';
                return;
            }
            try {
                const res = await fetchWithTimeout('/api/config');
                if (!res.ok) throw new Error('HTTP ' + res.status);
                appConfig = await res.json();
                document.getElementById('default-cwd').textContent = appConfig.defaultWorkingDirectory || 'Current folder';
                if (appConfig?.restoreStatus) applyStartupRestoreStatus(appConfig.restoreStatus);
            } catch (e) {
                document.getElementById('default-cwd').textContent = 'Current folder';
            }
        }

        function closeToolModal(e) {
            if (!e || e.target.id === 'modal-overlay') {
                document.getElementById('modal-overlay').style.display = 'none';
                window.pendingSkillHubSkill = null;
                window.pendingRoomMemberRoomId = null;
            }
        }

        function isLobbyVisible() {
            if (document.documentElement.classList.contains('glad-embed')) return false;
            return document.getElementById('lobby-view').classList.contains('active')
                || (typeof isSplitLayout === 'function' && isSplitLayout());
        }

        function scheduleSessionPolling() {
            clearTimeout(sessionPollTimer);
            sessionPollTimer = null;
            if (!isLobbyVisible()) return;

            const delay = document.hidden ? 30000 : 10000;
            sessionPollTimer = setTimeout(async () => {
                await loadSessions();
                scheduleSessionPolling();
            }, delay);
        }

        async function refreshSessionsNow() {
            clearTimeout(sessionPollTimer);
            sessionPollTimer = null;
            if (!isLobbyVisible()) return;
            if (lobbyTab === 'schedules') {
                await loadSchedules();
                scheduleSessionPolling();
                return;
            }
            if (lobbyTab === 'rooms') {
                if (typeof loadRooms === 'function') await loadRooms();
                scheduleSessionPolling();
                return;
            }
            await loadSessions();
            scheduleSessionPolling();
        }

        function isSessionCompletionVisible(id) {
            if (document.hidden) return false;
            if (window.gladTabs?.isHosted() && !window.gladTabs.visible('session', id)) return false;
            if (window.gladTabs?.visible('session', id)) return true;
            if (id === activeSessionId && document.getElementById('terminal-view')?.classList.contains('active')) {
                return true;
            }
            if (!window.gladWorkspace?.isTiledMode() || document.body.classList.contains('tile-focus-open')) {
                return false;
            }
            return Boolean(document.querySelector(
                `.tile-session-window[data-session-id="${CSS.escape(String(id))}"]`
            ));
        }

        function noteSessionCompletion(id, revision) {
            const normalized = Number(revision) || 0;
            if (normalized > 0) {
                const previous = pendingCompletionRevisions.get(id) || 0;
                if (normalized < previous) return;
                pendingCompletionRevisions.set(id, normalized);
            }
            if (isSessionCompletionVisible(id)) void markCompletionRead(id, normalized);
            window.gladTabView?.report();
        }

        async function markCompletionRead(id, revision = 0) {
            if (revision > 0) {
                seenCompletionRevisions.set(id, Math.max(
                    seenCompletionRevisions.get(id) || 0,
                    revision
                ));
            }
            try {
                const response = await fetchWithTimeout('/api/sessions/' + id + '/completion/read', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(revision > 0 ? { revision } : {})
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || `HTTP ${response.status}`);
                if (result.cleared === false) return false;
                if (revision === 0 || pendingCompletionRevisions.get(id) === revision) {
                    pendingCompletionRevisions.delete(id);
                }
                document.querySelectorAll(
                    `.session-card[data-session-id="${CSS.escape(String(id))}"] .completion-dot`
                ).forEach(dot => dot.remove());
                window.gladTabView?.report();
                return true;
            } catch (e) {
                log('Failed to mark completion read: ' + e.message);
                return false;
            }
        }

        document.addEventListener('DOMContentLoaded', () => {
            if (!document.documentElement.classList.contains('glad-embed')) {
                void pollStartupRestoreStatus(true);
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            for (const [id, revision] of pendingCompletionRevisions) {
                if (isSessionCompletionVisible(id)) void markCompletionRead(id, revision);
            }
        });
