// Per-room LAN MCP sharing modal with password management and one-click client configs.
(() => {
    let shareState = null;
    let selectedUrl = '';
    let activeClientTab = 'claude';
    let loadSeq = 0;
    let saving = false;

    function syncRoomMcpShareIndicator() {
        const btn = document.getElementById('room-mcp-share-open');
        if (!btn) return;
        const enabled = Boolean(activeRoom?.mcpShareEnabled);
        btn.classList.toggle('mcp-share-active', enabled);
        btn.setAttribute('aria-pressed', String(enabled));
        btn.title = enabled ? 'LAN MCP sharing enabled' : 'Share group MCP over LAN';
    }

    function setShareStatus(message, type = '') {
        const el = document.getElementById('room-mcp-share-status');
        if (!el) return;
        el.textContent = message || '';
        el.className = `room-mcp-share-status${type ? ` ${type}` : ''}`;
    }

    function generateStrongPassword(length = 24) {
        const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
        const bytes = new Uint8Array(length);
        if (window.crypto?.getRandomValues) {
            window.crypto.getRandomValues(bytes);
        } else {
            for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
        }
        let result = '';
        for (let i = 0; i < length; i++) result += charset[bytes[i] % charset.length];
        return result;
    }

    function buildServerSlug(roomId) {
        const clean = String(roomId || 'room').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'room';
        return `glad-room-${clean}`;
    }

    function escapeTomlString(value) {
        return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    function escapeShellDoubleQuotes(value) {
        return String(value || '').replace(/([\\"`$])/g, '\\$1');
    }

    function currentUrl() {
        if (selectedUrl) return selectedUrl;
        if (!shareState) return '';
        return shareState.defaultUrl || (shareState.urls && shareState.urls[0]) || shareState.localUrl || '';
    }

    function currentPassword() {
        const input = document.getElementById('room-mcp-share-password');
        return input ? input.value : (shareState?.password || '');
    }

    function currentAuthHeader() {
        const pwd = currentPassword() || '<password>';
        return `Authorization: Bearer ${pwd}`;
    }

    function buildClientConfigs() {
        const url = currentUrl();
        const pwd = currentPassword() || '<password>';
        const name = buildServerSlug(shareState?.roomId || activeRoomId);
        const claudeCli = `claude mcp add --transport http ${name} "${escapeShellDoubleQuotes(url)}" --header "Authorization: Bearer ${escapeShellDoubleQuotes(pwd)}"`;
        const claudeJson = JSON.stringify({
            mcpServers: {
                [name]: {
                    type: 'http',
                    url,
                    headers: {
                        Authorization: `Bearer ${pwd}`
                    }
                }
            }
        }, null, 2);
        const codexToml = `[mcp_servers.${name}]\nurl = "${escapeTomlString(url)}"\nhttp_headers = { Authorization = "Bearer ${escapeTomlString(pwd)}" }`;
        const cursorJson = JSON.stringify({
            mcpServers: {
                [name]: {
                    url,
                    headers: {
                        Authorization: `Bearer ${pwd}`
                    }
                }
            }
        }, null, 2);
        return { claudeCli, claudeJson, codexToml, cursorJson };
    }

    function collectAvailableUrls(data) {
        const list = [];
        const pushUnique = value => {
            if (value && !list.includes(value)) list.push(value);
        };
        pushUnique(data?.defaultUrl);
        for (const item of data?.urls || []) pushUnique(item);
        pushUnique(data?.localUrl);
        return list;
    }

    function renderCopySection() {
        const copySection = document.getElementById('room-mcp-share-copy-section');
        if (!copySection || !shareState) return;
        const enabledToggle = document.getElementById('room-mcp-share-enabled');
        const showCopy = Boolean(shareState.enabled || enabledToggle?.checked);
        copySection.hidden = !showCopy;
        if (!showCopy) return;

        const url = currentUrl();
        const authHeader = currentAuthHeader();
        const urlDisplay = document.getElementById('room-mcp-share-url-display');
        const headerDisplay = document.getElementById('room-mcp-share-header-display');
        if (urlDisplay) urlDisplay.textContent = url;
        if (headerDisplay) headerDisplay.textContent = authHeader;

        const configs = buildClientConfigs();
        const claudeCliEl = document.getElementById('room-mcp-claude-cli');
        const claudeJsonEl = document.getElementById('room-mcp-claude-json');
        const codexTomlEl = document.getElementById('room-mcp-codex-toml');
        const cursorJsonEl = document.getElementById('room-mcp-cursor-json');
        if (claudeCliEl) claudeCliEl.textContent = configs.claudeCli;
        if (claudeJsonEl) claudeJsonEl.textContent = configs.claudeJson;
        if (codexTomlEl) codexTomlEl.textContent = configs.codexToml;
        if (cursorJsonEl) cursorJsonEl.textContent = configs.cursorJson;

        document.querySelectorAll('[data-mcp-client-tab]').forEach(btn => {
            const active = btn.dataset.mcpClientTab === activeClientTab;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('[data-mcp-client-panel]').forEach(panel => {
            panel.hidden = panel.dataset.mcpClientPanel !== activeClientTab;
        });
    }

    function renderShareModal(data) {
        shareState = data;
        const enabledInput = document.getElementById('room-mcp-share-enabled');
        const passwordInput = document.getElementById('room-mcp-share-password');
        const urlSelect = document.getElementById('room-mcp-share-url-select');
        const urlSelectWrap = document.getElementById('room-mcp-share-url-select-wrap');

        if (enabledInput) enabledInput.checked = Boolean(data.enabled);
        if (passwordInput) passwordInput.value = data.password || '';

        const urls = collectAvailableUrls(data);
        selectedUrl = urls.includes(selectedUrl) ? selectedUrl : (data.defaultUrl || urls[0] || '');
        if (urlSelect && urlSelectWrap) {
            urlSelect.innerHTML = urls.map(u => `<option value="${escapeHtml(u)}"${u === selectedUrl ? ' selected' : ''}>${escapeHtml(u)}</option>`).join('');
            urlSelectWrap.hidden = urls.length <= 1;
        }
        renderCopySection();
    }

    async function copyMcpValue(value, button) {
        if (!value) return;
        if (typeof copyWorkbenchText === 'function') {
            await copyWorkbenchText(value, button);
            return;
        }
        try {
            await copyTextToClipboard(value);
            if (button) {
                const prev = button.textContent;
                button.textContent = 'Copied';
                setTimeout(() => { button.textContent = prev; }, 1200);
            }
        } catch (_) {
            setShareStatus('Copy unavailable. Select and copy manually.', 'error');
        }
    }

    async function openRoomMcpShare() {
        if (!activeRoomId) return;
        const overlay = document.getElementById('room-mcp-share-overlay');
        if (!overlay) return;
        overlay.classList.add('active');
        const subtitle = document.getElementById('room-mcp-share-subtitle');
        if (subtitle) subtitle.textContent = activeRoom?.name ? `${activeRoom.name} · Read-only LAN MCP` : 'Read-only LAN MCP for this group only';
        setShareStatus('Loading MCP sharing settings…');
        const roomId = activeRoomId;
        const seq = ++loadSeq;
        try {
            const response = await fetchWithTimeout(`/api/rooms/${encodeURIComponent(roomId)}/mcp-share`, { cache: 'no-store' }, 15000);
            const data = await response.json();
            if (seq !== loadSeq || roomId !== activeRoomId) return;
            if (!response.ok || data.success === false) throw new Error(data.error || `HTTP ${response.status}`);
            renderShareModal(data);
            setShareStatus(data.enabled ? 'LAN MCP sharing is active for this group.' : 'Sharing is currently off.');
            if (activeRoom) {
                activeRoom.mcpShareEnabled = Boolean(data.enabled);
                syncRoomMcpShareIndicator();
            }
        } catch (error) {
            if (seq === loadSeq && roomId === activeRoomId) {
                setShareStatus(error.message || 'Could not load MCP sharing settings.', 'error');
            }
        }
    }

    function closeRoomMcpShare(event) {
        if (event && event.target.id !== 'room-mcp-share-overlay') return;
        loadSeq++;
        document.getElementById('room-mcp-share-overlay')?.classList.remove('active');
    }

    function toggleRoomMcpPasswordVisibility(button) {
        const input = document.getElementById('room-mcp-share-password');
        if (!input) return;
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        if (button) {
            button.textContent = showing ? 'Show' : 'Hide';
            button.setAttribute('aria-pressed', String(!showing));
        }
    }

    function generateRoomMcpPassword() {
        const input = document.getElementById('room-mcp-share-password');
        if (!input) return;
        input.value = generateStrongPassword(24);
        input.type = 'text';
        const toggleBtn = document.getElementById('room-mcp-password-toggle');
        if (toggleBtn) {
            toggleBtn.textContent = 'Hide';
            toggleBtn.setAttribute('aria-pressed', 'true');
        }
        renderCopySection();
        setShareStatus('Generated a strong password. Click Save to apply.');
    }

    function selectRoomMcpUrl(url) {
        selectedUrl = url;
        renderCopySection();
    }

    function selectRoomMcpClientTab(tab) {
        activeClientTab = tab;
        renderCopySection();
    }

    async function saveRoomMcpShare() {
        if (!activeRoomId || saving) return;
        const roomId = activeRoomId;
        const enabled = Boolean(document.getElementById('room-mcp-share-enabled')?.checked);
        let password = document.getElementById('room-mcp-share-password')?.value || '';

        if (enabled && !password) {
            password = generateStrongPassword(24);
            const pwdEl = document.getElementById('room-mcp-share-password');
            if (pwdEl) pwdEl.value = password;
        }
        if (enabled && (new TextEncoder().encode(password).length < 4 || new TextEncoder().encode(password).length > 128)) {
            setShareStatus('Password must be 4 to 128 bytes when sharing is enabled.', 'error');
            document.getElementById('room-mcp-share-password')?.focus();
            return;
        }

        const saveBtn = document.getElementById('room-mcp-share-save');
        saving = true;
        if (saveBtn) saveBtn.disabled = true;
        setShareStatus('Saving…');
        try {
            const response = await fetchWithTimeout(`/api/rooms/${encodeURIComponent(roomId)}/mcp-share`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled, password })
            }, 15000);
            const data = await response.json();
            if (!response.ok || data.success === false) throw new Error(data.error || `HTTP ${response.status}`);
            if (roomId !== activeRoomId) return;
            renderShareModal(data);
            if (activeRoom) {
                activeRoom.mcpShareEnabled = Boolean(data.enabled);
                syncRoomMcpShareIndicator();
            }
            setShareStatus(data.enabled ? 'Saved. LAN MCP sharing is now active.' : 'Saved. LAN MCP sharing is disabled.', 'success');
            if (typeof showAppToast === 'function') {
                showAppToast(data.enabled ? 'Group LAN MCP sharing enabled' : 'Group LAN MCP sharing disabled', 'success');
            }
        } catch (error) {
            if (roomId === activeRoomId) setShareStatus(error.message || 'Could not save MCP sharing settings.', 'error');
        } finally {
            saving = false;
            if (saveBtn) saveBtn.disabled = false;
        }
    }

    function copyRoomMcpItem(kind, button) {
        const configs = buildClientConfigs();
        const map = {
            url: currentUrl(),
            header: currentAuthHeader(),
            password: currentPassword(),
            'claude-cli': configs.claudeCli,
            'claude-json': configs.claudeJson,
            'codex-toml': configs.codexToml,
            'cursor-json': configs.cursorJson
        };
        const value = map[kind];
        if (!value) {
            setShareStatus('Nothing to copy yet.', 'error');
            return;
        }
        void copyMcpValue(value, button);
    }

    window.syncRoomMcpShareIndicator = syncRoomMcpShareIndicator;
    window.openRoomMcpShare = openRoomMcpShare;
    window.closeRoomMcpShare = closeRoomMcpShare;
    window.toggleRoomMcpPasswordVisibility = toggleRoomMcpPasswordVisibility;
    window.generateRoomMcpPassword = generateRoomMcpPassword;
    window.selectRoomMcpUrl = selectRoomMcpUrl;
    window.selectRoomMcpClientTab = selectRoomMcpClientTab;
    window.saveRoomMcpShare = saveRoomMcpShare;
    window.copyRoomMcpItem = copyRoomMcpItem;
    window.renderRoomMcpShareCopy = renderCopySection;
})();
