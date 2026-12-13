        function applySessionName(id, name) {
            if (typeof name !== 'string') return;
            window.gladTabs?.update('session', id, { name });
            if (id === activeSessionId) document.getElementById('session-title').textContent = name;
            document.querySelectorAll(`.session-card[data-session-id="${CSS.escape(id)}"] .session-name`).forEach(card => {
                card.textContent = name; card.title = name;
            });
            for (const session of sessionListData || []) {
                if (session.id === id) session.name = name;
            }
            if (typeof tiledWorkspace !== 'undefined') {
                const session = tiledWorkspace.sessions.find(item => item.id === id);
                if (session) session.name = name;
            }
            const tile = document.querySelector(`.tile-session-window[data-session-id="${CSS.escape(id)}"] .tile-session-title-row strong`);
            if (tile) { tile.textContent = name; tile.title = name; }
        }

        function joinSession(id, sessionName, toolKey = null, completionRevision = null) {
            if (window.gladTabs?.navigate('session', id, sessionName, toolKey, completionRevision)) return;
            if (typeof cleanupLobbyHistoryView === 'function') cleanupLobbyHistoryView();
            closeClaudeInfo();
            if (id !== activeSessionId && typeof composerSendInFlight === 'function' && composerSendInFlight()) {
                showAppToast('Wait for the current message to be accepted before switching sessions.', 'info');
                return;
            }
            if (isClaudeSession()) disconnectClaudeQuestionReplies();
            saveComposerDraft();
            if (activeRoomId && !window.gladRoomSessionReturn) {
                saveRoomDraft(); stopRoomControls(); activeRoomId = null; activeRoom = null;
                document.body.classList.remove('room-open');
            }
            if (id !== activeSessionId) { currentDirPath = ''; currentCommitHash = ''; }
            stopTimedInputTimers();
            activeSessionId = id;
            closeSessionSpeed(); void loadSessionSpeedBadge(id);
            window.activeSessionId = id;
            activeToolKey = toolKey;
            restoreComposerDraft(id);
            if (typeof resetComposerSendState === 'function') resetComposerSendState();
            clearTimeout(sessionPollTimer);
            sessionPollTimer = null;
            if (completionRevision !== null) noteSessionCompletion(id, completionRevision);
            loadTimedInputs();
            document.getElementById('session-title').innerText = sessionName ?? '';
            updateToolShortcuts(activeToolKey);
            if (window.gladRoomSessionReturn) {
                document.getElementById('terminal-view').classList.add('active');
                document.body.classList.add('room-session-open');
            } else if (window.gladWorkspace?.isTiledMode()) {
                window.gladWorkspace.prepareTiledDialogView('terminal-view');
            } else {
                document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
                document.getElementById('terminal-view').classList.add('active');
            }
            setClaudeModeEnabled(isClaudeSession());
            if (currentSocket) { currentSocket.close(); currentSocket = null; }
            structuredReconnectDelay = 1000;
            initTerminal(id);
            if (typeof isSplitLayout === 'function' && isSplitLayout()) refreshSessionsNow();
        }

        function sessionWebSocketUrl(sessionId) {
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const query = new URLSearchParams({ sessionId: String(sessionId), history: 'tail' });
            return `${protocol}//${window.location.host}/ws?${query}`;
        }

        for (const [kind, adapter] of Object.entries({
            codex: {
                messages: () => codexMessages, setMessages: value => { codexMessages = value; },
                permissions: () => codexPendingPermissions, setPermissions: value => { codexPendingPermissions = value; },
                container: () => document.getElementById('codex-chat-container'), render: () => renderCodexChat()
            },
            'claude-code': {
                messages: () => claudeMessages, setMessages: value => { claudeMessages = value; },
                permissions: () => claudePendingPermissions, setPermissions: value => { claudePendingPermissions = value; },
                container: () => document.getElementById('claude-chat-container'), render: () => renderClaudeChat()
            },
            antigravity: {
                messages: () => antigravityMessages, setMessages: value => { antigravityMessages = value; },
                permissions: () => antigravityPendingPermissions, setPermissions: value => { antigravityPendingPermissions = value; },
                container: () => document.getElementById('antigravity-chat-container'), render: () => renderAntigravityChat()
            }
        })) window.gladConversationPages?.register(kind, adapter);

        let structuredReconnectDelay = 1000;

        function reconnectStructuredSession(sessionId, socket, connect) {
            if (currentSocket !== socket || activeSessionId !== sessionId) return;
            const delay = structuredReconnectDelay;
            structuredReconnectDelay = Math.min(delay * 2, 10000);
            // 网关可能关闭空闲 WebSocket；继续当前会话时重新取得完整快照。
            setTimeout(() => {
                if (currentSocket === socket && activeSessionId === sessionId) connect(sessionId);
            }, delay);
        }

        let terminalInitializationSequence = 0;
        async function initTerminal(sessionId) {
            const generation = ++terminalInitializationSequence;
            if (isClaudeSession()) {
                initClaudeSession(sessionId);
                return;
            }
            if (isCodexSession()) {
                initCodexSession(sessionId);
                return;
            }
            if (isAntigravitySession()) {
                initAntigravitySession(sessionId);
                return;
            }
            try {
                await window.gladAssets.loadTerminal();
            } catch (error) {
                if (activeSessionId === sessionId) { showAppToast(error.message, 'error'); showLobby(); }
                return;
            }
            if (activeSessionId !== sessionId || generation !== terminalInitializationSequence) return;
            function isTerminalAutoResponse(data) {
                return /^\x1b\[\?[\d;]*c$/.test(data) || /^\x1b\[>[\d;]*c$/.test(data);
            }
            if (!term) {
                term = new Terminal({ theme: typeof getGladTerminalTheme === 'function' ? getGladTerminalTheme() : { background: '#000', foreground: '#fff', cursor: '#0f0' }, cursorBlink: true, fontSize: 14, cursorStyle: 'bar', scrollback: 10000 });
                fitAddon = new FitAddon.FitAddon();
                term.loadAddon(fitAddon);
                term.open(document.getElementById('terminal'));
                term.onData(data => {
                    if (isTerminalAutoResponse(data)) return;
                    let finalData = data;
                    if (modifiers.ctrl && data.length === 1) {
                        const code = data.toLowerCase().charCodeAt(0);
                        if (code >= 97 && code <= 122) finalData = String.fromCharCode(code - 96);
                    }
                    sendWS(finalData);
                });
            } else { term.clear(); }
            const socket = new WebSocket(sessionWebSocketUrl(sessionId));
            currentSocket = socket;
            socket.onopen = () => {
                syncLayout();
                setTimeout(() => logViewSnapshot('ws-open'), 300);
            };
            socket.onmessage = (e) => {
                if (currentSocket !== socket || activeSessionId !== sessionId) return;
                const msg = JSON.parse(e.data);
                if (msg.type === 'output') term.write(msg.data);
                if (msg.type === 'reset') term.reset();
                if (msg.type === 'exit') showLobby();
            };
        }

        let claudeInitializationSequence = 0;
        async function initClaudeSession(sessionId) {
            const initialization = ++claudeInitializationSequence;
            window.gladConversationPages?.activate(sessionId, 'claude-code');
            closeCodexQuestionReply();
            activeSessionHydrated = false;
            claudeMessages = [];
            claudePendingPermissions = [];
            claudeStatus = 'idle';
            syncComposerSendState();
            const runtimeConfig = await refreshClaudeRuntimeConfig();
            if (initialization !== claudeInitializationSequence || activeSessionId !== sessionId || !isClaudeSession()) return;
            claudeState = {
                permissionMode: 'auto',
                model: (runtimeConfig && runtimeConfig.defaultModel) || 'default',
                effort: (runtimeConfig && runtimeConfig.defaultEffort) || 'medium',
                claudeSessionId: null,
                resumeSessionId: null,
                canAbort: false,
                canCompact: true,
                compacting: false,
                pendingPermissionCount: 0,
                pendingQuestionCount: 0,
                commands: []
            };
            claudeResumePanelOpen = false;
            claudeForkPanelOpen = false;
            claudePickerOpen = null;
            claudeStatusPending = false;
            clearTimeout(claudeInfoTimer); claudeInfoTimer = null; closeClaudeInfo();
            claudePromptPanelOpen = false;
            claudeSkillPanelOpen = false;
            claudeCommandPanelOpen = false;
            document.getElementById('claude-resume-panel').classList.remove('active');
            document.getElementById('claude-resume-panel').innerHTML = '';
            document.getElementById('claude-fork-panel').classList.remove('active');
            document.getElementById('claude-fork-panel').innerHTML = '';
            for (const id of ['claude-prompt-panel', 'claude-skill-panel', 'claude-command-panel']) {
                const panel = document.getElementById(id);
                panel.classList.remove('active');
                panel.innerHTML = '';
            }
            closeClaudePicker();
            updateTerminalControlsHeight();
            applyClaudeRuntimeConfig(runtimeConfig);
            applyClaudeState(claudeState);
            renderClaudeChat();
            connectClaudeSocket(sessionId);
        }

        function connectClaudeSocket(sessionId) {
            activeSessionHydrated = false;
            currentSocket = new WebSocket(sessionWebSocketUrl(sessionId));
            const socket = currentSocket;
            syncComposerSendState();
            socket.onopen = () => {
                if (currentSocket !== socket || activeSessionId !== sessionId) return;
                handleComposerSocketOpen();
                logViewSnapshot('claude-ws-open');
            };
            socket.onclose = event => {
                if (currentSocket === socket && activeSessionId === sessionId) {
                    activeSessionHydrated = false;
                    reconnectStructuredSession(sessionId, socket, connectClaudeSocket);
                    if (claudeStatusPending) failClaudeInfo('Connection lost while reading status. Reconnect and retry.');
                    disconnectClaudeQuestionReplies();
                    handleComposerSocketClose(event);
                }
            };
            socket.onerror = () => {
                if (currentSocket === socket) syncComposerSendState();
            };
            socket.onmessage = (e) => {
                if (currentSocket !== socket || activeSessionId !== sessionId) return;
                const msg = JSON.parse(e.data);
                if (msg.type === 'send-result') handleComposerSendResult(msg);
                if (msg.type === 'user-input-result') settleClaudeQuestionReply(msg.id, msg.clientMessageId, msg.success ? '' : msg.error || 'Could not send your answer');
                if (msg.type === 'claude-snapshot' && msg.snapshot) {
                    msg.snapshot = window.gladConversationPages?.acceptSnapshot(sessionId, msg.snapshot) || msg.snapshot;
                    applySessionName(sessionId, msg.snapshot.name);
                    claudeMessages = msg.snapshot.messages || [];
                    claudePendingPermissions = msg.snapshot.pendingPermissions || [];
                    claudeStatus = msg.snapshot.status || 'idle';
                    applyClaudeState(msg.snapshot.state || {
                        status: claudeStatus,
                        pendingPermissionCount: claudePendingPermissions.filter(item => item.status === 'pending').length,
                        canAbort: claudeStatus === 'thinking'
                    }, { providerStateReceived: true });
                    activeSessionHydrated = true;
                    structuredReconnectDelay = 1000;
                    syncComposerSendState();
                    renderClaudeChat();
                    if (msg.snapshot.hasUnreadCompletion) {
                        noteSessionCompletion(sessionId, msg.snapshot.completionRevision);
                    }
                }
                if (msg.type === 'claude-event') {
                    applyClaudeEvent(msg.event);
                    if (msg.event?.type === 'completion') noteSessionCompletion(sessionId, msg.event.revision);
                }
                if (msg.type === 'error') {
                    if (claudeStatusPending) failClaudeInfo(msg.message || 'Could not read Claude status.');
                    else showAppToast(msg.message || 'Claude request failed.');
                }
                if (msg.type === 'exit') showLobby();
            };
        }

        function initCodexSession(sessionId) {
            window.gladConversationPages?.activate(sessionId, 'codex');
            closeCodexQuestionReply();
            activeSessionHydrated = false;
            codexMessages = [];
            codexPendingPermissions = [];
            codexModelPanelOpen = false;
            codexModelCandidate = null;
            codexModelFastCandidate = false;
            codexFastSwitchPending = false;
            codexResumePanelOpen = false;
            codexForkPanelOpen = false;
            codexPromptPanelOpen = false;
            codexPromptItems = [];
            codexPromptNextOffset = 0;
            codexPromptHasMore = false;
            codexPromptTotal = 0;
            codexPromptLoading = false;
            codexExpandedPrompts = new Set();
            codexSkillPanelOpen = false;
            codexSkillItems = [];
            codexSkillLoading = false;
            codexSkillQuery = '';
            codexSkillError = '';
            codexDetailRequestSeq = 0;
            codexDetailRequests = new Map();
            codexDetailFailures.clear();
            codexDetailRevisions = new Map();
            clearTimeout(codexDetailRefreshTimer);
            codexDetailRefreshTimer = null;
            codexDetailRefreshIds = new Set();
            codexStatusPending = false;
            codexSettingsSaveQueue = Promise.resolve(true);
            codexSettingsRequestSequence += 1;
            document.getElementById('codex-model-panel').classList.remove('active');
            document.getElementById('codex-resume-panel').classList.remove('active');
            document.getElementById('codex-fork-panel').classList.remove('active');
            document.getElementById('codex-prompt-panel').classList.remove('active');
            document.getElementById('codex-skill-panel').classList.remove('active');
            document.getElementById('codex-control-rail').scrollLeft = 0;
            codexState = createDefaultCodexState();
            setClaudeModeEnabled(false);
            applyCodexState(codexState);
            installCodexLazyDetailHandler();
            connectCodexSocket(sessionId);
        }

        function connectCodexSocket(sessionId) {
            activeSessionHydrated = false;
            currentSocket = new WebSocket(sessionWebSocketUrl(sessionId));
            const socket = currentSocket;
            syncComposerSendState();
            socket.onopen = () => {
                if (currentSocket !== socket || activeSessionId !== sessionId) return;
                handleComposerSocketOpen();
                flushPendingCodexStatus(socket);
            };
            socket.onclose = event => {
                if (currentSocket === socket && activeSessionId === sessionId) {
                    activeSessionHydrated = false;
                    reconnectStructuredSession(sessionId, socket, connectCodexSocket);
                    for (const pending of codexDetailRequests.values()) { clearTimeout(pending.timer); pending.resolve(false); }
                    codexDetailRequests.clear();
                    handleComposerSocketClose(event);
                    renderCodexChat();
                }
            };
            socket.onerror = () => {
                if (currentSocket === socket) syncComposerSendState();
            };
            socket.onmessage = (e) => {
                if (currentSocket !== socket || activeSessionId !== sessionId) return;
                const msg = JSON.parse(e.data);
                if (msg.type === 'send-result') handleComposerSendResult(msg);
                if (msg.type === 'codex-snapshot' && msg.snapshot) {
                    msg.snapshot = window.gladConversationPages?.acceptSnapshot(sessionId, msg.snapshot) || msg.snapshot;
                    applySessionName(sessionId, msg.snapshot.name);
                    codexMessages = msg.snapshot.messages || [];
                    codexPendingPermissions = msg.snapshot.pendingPermissions || [];
                    applyCodexState(msg.snapshot.state || {}, { providerStateReceived: true });
                    activeSessionHydrated = true;
                    structuredReconnectDelay = 1000;
                    syncComposerSendState();
                    if (msg.snapshot.hasUnreadCompletion) {
                        noteSessionCompletion(sessionId, msg.snapshot.completionRevision);
                    }
                }
                if (msg.type === 'codex-detail-response' && msg.detail) applyCodexDetailResponse(msg);
                if (msg.type === 'error') handleCodexCommandError(msg);
                if (msg.type === 'codex-event') {
                    applyCodexEvent(msg.event);
                    if (msg.event?.type === 'completion') noteSessionCompletion(sessionId, msg.event.revision);
                }
                if (msg.type === 'exit') showLobby();
            };
        }

        function sendWS(data) {
            if (currentSocket && currentSocket.readyState === 1) currentSocket.send(JSON.stringify({ type: 'input', data }));
        }

        let layoutTimer = null;
        let layoutKeepAtBottom = false;

        function isTerminalAtBottom() {
            if (!term || !term.buffer || !term.buffer.active) return true;
            const active = term.buffer.active;
            return active.viewportY >= active.baseY - 1;
        }

        function scrollTerminalViewportToBottom() {
            if (!term) return;
            term.scrollToBottom();
            const viewport = document.querySelector('#terminal .xterm-viewport');
            if (viewport) viewport.scrollTop = viewport.scrollHeight;
        }

        function restoreTerminalBottomSoon() {
            scrollTerminalViewportToBottom();
            requestAnimationFrame(() => {
                scrollTerminalViewportToBottom();
                requestAnimationFrame(scrollTerminalViewportToBottom);
            });
            setTimeout(scrollTerminalViewportToBottom, 120);
        }

        function syncLayout(options = {}) {
            if (!fitAddon || !currentSocket) return;
            const keepAtBottom = typeof options.keepAtBottom === 'boolean' ? options.keepAtBottom : isTerminalAtBottom();
            layoutKeepAtBottom = layoutKeepAtBottom || keepAtBottom;
            clearTimeout(layoutTimer);
            layoutTimer = setTimeout(() => {
                const shouldRestoreBottom = layoutKeepAtBottom;
                layoutKeepAtBottom = false;
                fitAddon.fit();
                if (shouldRestoreBottom) restoreTerminalBottomSoon();
                if (currentSocket.readyState === 1) currentSocket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
            }, 50);
        }

        function previewText(text, maxChars = 320) {
            if (!text) return '';
            const normalized = String(text)
                .replace(/\r/g, '\\r')
                .replace(/\n/g, '\\n')
                .replace(/\t/g, '\\t')
                .replace(/\x1b/g, '\\x1b');
            return normalized.length > maxChars ? normalized.slice(-maxChars) : normalized;
        }

        async function logClientDebug(event, payload) {
            try {
                await fetch('/api/debug/client-log', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: activeSessionId, event, payload })
                });
            } catch (_) {}
        }

        function snapshotTerminalBuffer(maxLines = 12) {
            if (!term || !term.buffer || !term.buffer.active) return null;
            const active = term.buffer.active;
            const totalLines = active.length || 0;
            const start = Math.max(0, totalLines - maxLines);
            const tailLines = [];
            for (let i = start; i < totalLines; i++) {
                const line = active.getLine(i);
                if (!line) continue;
                tailLines.push(line.translateToString(true));
            }
            return {
                cols: term.cols,
                rows: term.rows,
                baseY: active.baseY,
                viewportY: active.viewportY,
                cursorX: active.cursorX,
                cursorY: active.cursorY,
                totalLines,
                tailPreview: previewText(tailLines.join('\n'))
            };
        }

        function logViewSnapshot(event) {
            logClientDebug(event, {
                sessionId: activeSessionId,
                terminalSnapshot: snapshotTerminalBuffer()
            });
        }

        // Navigation
        function showSessionSubview(viewId) {
            if (viewId !== 'terminal-view') window.gladTabView?.capture();
            clearTimeout(sessionPollTimer);
            sessionPollTimer = null;
            if (window.gladRoomSessionReturn) {
                for (const id of ['terminal-view', 'history-view', 'git-view']) {
                    document.getElementById(id)?.classList.toggle('active', id === viewId);
                }
                document.getElementById('room-view')?.classList.add('active');
                document.body.classList.add('room-session-open');
            } else if (window.gladWorkspace?.isTiledMode()) window.gladWorkspace.prepareTiledDialogView(viewId);
            else {
                document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
                document.getElementById(viewId).classList.add('active');
            }
        }

        function showTerminal() {
            showSessionSubview('terminal-view');
            logViewSnapshot('show-terminal');
            syncLayout({ keepAtBottom: false });
            requestAnimationFrame(() => window.gladTabView?.restore());
        }

        function showGitPreview() {
            showSessionSubview('git-view');
            switchGitTab('changes');
        }

        let historyWrapEnabled = true;

        function showHistory() {
            showSessionSubview('history-view');
            logViewSnapshot('show-history-before-load');
            loadHistory();
        }

        function toggleHistoryWrap() {
            historyWrapEnabled = !historyWrapEnabled;
            const contentEl = document.getElementById('history-content');
            contentEl.classList.toggle('nowrap', !historyWrapEnabled);
            document.getElementById('history-wrap-btn').style.color = historyWrapEnabled ? 'var(--primary)' : 'var(--text-dim)';
        }

        let historyRequestGeneration = 0;
        async function loadHistory() {
            const generation = ++historyRequestGeneration;
            const sessionId = activeSessionId;
            const contentEl = document.getElementById('history-content');
            const metaEl = document.getElementById('history-meta');
            if (!activeSessionId) {
                metaEl.textContent = 'No active session.';
                contentEl.textContent = '';
                return;
            }

            metaEl.textContent = 'Loading...';
            try {
                const res = await fetchWithTimeout(`/api/sessions/${encodeURIComponent(sessionId)}/history`, {}, 30000);
                const data = await res.json();
                if (activeSessionId !== sessionId || generation !== historyRequestGeneration) return;
                if (!data.success) throw new Error(data.error || 'Failed to load history');

                const updatedAt = data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString() : 'unknown';
                const size = typeof data.bytes === 'number' ? `${Math.round(data.bytes / 1024)} KB` : 'unknown size';
                const truncated = data.truncated ? ' | truncated' : '';
                metaEl.textContent = `${data.tool || 'Session'} | ${data.lines || 0} lines | ${size} | updated ${updatedAt}${truncated}`;
                contentEl.textContent = data.text || 'No readable history yet.';
                contentEl.classList.toggle('nowrap', !historyWrapEnabled);
                document.getElementById('history-wrap-btn').style.color = historyWrapEnabled ? 'var(--primary)' : 'var(--text-dim)';
                logClientDebug('history-loaded', {
                    meta: metaEl.textContent,
                    historyLines: data.lines || 0,
                    historyBytes: data.bytes || 0,
                    historyTail: previewText(data.text || '')
                });
                requestAnimationFrame(() => {
                    contentEl.scrollTop = contentEl.scrollHeight;
                });
            } catch (e) {
                if (activeSessionId !== sessionId || generation !== historyRequestGeneration) return;
                metaEl.textContent = 'Failed to load history.';
                contentEl.textContent = e.message;
                logClientDebug('history-load-failed', { message: e.message });
            }
        }

        async function copyHistoryContent() {
            const contentEl = document.getElementById('history-content');
            const text = contentEl.textContent || '';
            if (!text || text === 'Loading...' || text === 'No readable history yet.') {
                showAppToast('No history to copy.', 'info');
                return;
            }

            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(text);
                } else {
                    const range = document.createRange();
                    range.selectNode(contentEl);
                    window.getSelection().removeAllRanges();
                    window.getSelection().addRange(range);
                    document.execCommand('copy');
                    window.getSelection().removeAllRanges();
                }
                showAppToast('History copied.', 'success');
            } catch (e) {
                showAppToast('Copy failed. You can select the history text manually.', 'error');
            }
        }
