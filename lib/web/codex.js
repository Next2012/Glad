const codexDetailFailures = new Set();
const codexDetailRetryGroups = new WeakSet();

        function codexText(text) { return escapeHtml(text || '').replace(/\n/g, '<br>'); }
        function codexReadyForInput() {
            return codexState.status === 'idle'
                && !codexState.aborting && !codexState.resuming && !codexState.forking
                && !codexResumeInFlight && !codexForkInFlight;
        }
        function codexCanSteer() {
            return Boolean(codexState.canSteer && codexState.turnId)
                && !codexState.aborting && !codexState.resuming && !codexState.forking
                && !codexResumeInFlight && !codexForkInFlight;
        }
        function codexComposerReady() { return codexReadyForInput() || codexCanSteer(); }
        function codexJson(value) {
            if (typeof value === 'string') return value;
            try { return JSON.stringify(value || {}, null, 2); } catch (_) { return String(value || ''); }
        }
        function codexToolStatus(item) {
            const status = item.toolStatus || 'running';
            if (status === 'inProgress') return 'running';
            if (status === 'failed' || status === 'declined') return status;
            if (status === 'completed') return item.exitCode && item.exitCode !== 0 ? 'failed' : 'completed';
            return status;
        }
        function codexMessageNeedsDetail(item) {
            if (!item?.hasDetail) return false;
            const loadedRevision = Number(codexDetailRevisions.get(String(item.id)) || 0);
            return !item.detailLoaded || loadedRevision < Number(item.detailRevision || 0);
        }
        function formatCodexDuration(durationMs) {
            const value = Number(durationMs || 0);
            if (!(value > 0)) return '';
            if (value < 1000) return `${Math.round(value)}ms`;
            const seconds = value / 1000;
            if (seconds < 10) return `${seconds.toFixed(1).replace(/\.0$/, '')}s`;
            if (seconds < 60) return `${Math.round(seconds)}s`;
            const minutes = Math.floor(seconds / 60);
            return `${minutes}m ${Math.round(seconds % 60)}s`;
        }
        function renderCodexDiff(diff) {
            return `<div class="codex-diff">${String(diff || '').split('\n').map(line => {
                const type = line.startsWith('+++') || line.startsWith('---') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '';
                return `<div class="codex-diff-line ${type}">${escapeHtml(line || ' ')}</div>`;
            }).join('')}</div>`;
        }
        function normalizeCodexChanges(changes) {
            if (Array.isArray(changes)) return changes.filter(Boolean).map(change => [change.path || 'File', change]);
            if (changes && typeof changes === 'object') return Object.entries(changes);
            return [];
        }
        function codexChangeDiff(change = {}) {
            if (typeof change.diff === 'string') return change.diff;
            if (typeof change.unified_diff === 'string') return change.unified_diff;
            const kind = change.kind && typeof change.kind === 'object' ? change.kind : {};
            const type = change.type || kind.type || '';
            const oldText = change.modify?.old_content ?? change.old_content ?? change.oldContent ?? (type === 'delete' ? change.content : change.delete?.content) ?? '';
            const newText = change.modify?.new_content ?? change.new_content ?? change.newContent ?? (type === 'add' ? change.content : change.add?.content) ?? '';
            if (!oldText && !newText) return '';
            return `${String(oldText).split('\n').map(line => `-${line}`).join('\n')}\n${String(newText).split('\n').map(line => `+${line}`).join('\n')}`;
        }
        function renderCodexPatch(item) {
            const entries = normalizeCodexChanges(item.changes || item.input?.changes);
            if (!entries.length) return `<div class="codex-tool-body"><pre class="codex-tool-code">${escapeHtml(codexJson(item.input))}</pre></div>`;
            return entries.map(([path, change]) => {
                const kind = change?.type || change?.kind?.type || 'edit';
                const move = change?.move_path || change?.kind?.move_path;
                const diff = codexChangeDiff(change);
                return `<details class="codex-patch-file"><summary><span class="path">${escapeHtml(path)}${move ? ` → ${escapeHtml(move)}` : ''}</span><span class="codex-patch-kind">${escapeHtml(kind)}</span></summary>${diff ? renderCodexDiff(diff) : ''}</details>`;
            }).join('');
        }
        function renderCodexPermission(request, inline = false) {
            if (!request) return '';
            const pending = request.status === 'pending';
            const permissionId = escapeHtml(String(request.id || ''));
            const labels = { approved: 'Allowed once', approved_for_session: 'Allowed for session', denied: 'Denied', abort: 'Stopped' };
            const detail = request.reason || (request.input && Object.keys(request.input).length ? codexJson(request.input) : '');
            const result = labels[request.decision] || request.status;
            const content = `${detail ? `<div>${codexText(detail)}</div>` : ''}${pending ? `<div class="claude-permission-actions"><button class="small-btn primary" onclick="respondCodexPermission('${escapeHtml(request.id)}', 'approved')">Yes</button><button class="small-btn" onclick="respondCodexPermission('${escapeHtml(request.id)}', 'approved_for_session')">Yes, for session</button><button class="small-btn danger" onclick="respondCodexPermission('${escapeHtml(request.id)}', 'abort')">Stop and explain</button></div>` : `<div class="codex-permission-result">${escapeHtml(result)}</div>`}`;
            const summary = `<summary class="${inline ? 'codex-inline-permission-summary' : 'claude-tool-header'}"><strong>${escapeHtml(request.title || 'Permission required')}</strong><span class="codex-permission-summary-state">${escapeHtml(pending ? 'Approval required' : result + (request.actor ? ' · ' + request.actor : ''))}</span></summary>`;
            if (inline) return `<details class="codex-inline-permission" data-codex-key="permission-${permissionId}" data-codex-permission-id="${permissionId}">${summary}<div class="codex-inline-permission-body">${content}</div></details>`;
            return `<details class="claude-tool claude-tool-card claude-permission codex-permission-card" data-codex-key="permission-${permissionId}" data-codex-permission-id="${permissionId}">${summary}<div class="claude-tool-body">${content}</div></details>`;
        }

        function codexPermissionLayout(requests, items, rootThreadId) {
            const before = new Map();
            const after = new Map();
            const unplaced = [];
            const add = (map, item, request) => {
                const key = String(item.id || item.providerId || '');
                if (!key) { unplaced.push(request); return; }
                if (!map.has(key)) map.set(key, []);
                map.get(key).push(request);
            };
            for (const request of requests) {
                const requestThreadId = String(request.threadId || rootThreadId || '');
                const requestTurnId = String(request.turnId || '');
                let candidates = items.filter(item => {
                    const itemThreadId = String(item.threadId || rootThreadId || '');
                    return itemThreadId === requestThreadId && (!requestTurnId || String(item.turnId || '') === requestTurnId);
                });
                if (!candidates.length) {
                    candidates = items.filter(item => String(item.threadId || rootThreadId || '') === requestThreadId);
                }
                if (!candidates.length) { unplaced.push(request); continue; }
                const createdAt = Number(request.createdAt || 0);
                if (createdAt > 0) {
                    const preceding = candidates.filter(item => {
                        const timestamp = Number(item.createdAt || item.startedAtMs || 0);
                        return timestamp > 0 && timestamp <= createdAt;
                    });
                    if (preceding.length) { add(after, preceding[preceding.length - 1], request); continue; }
                    const following = candidates.find(item => Number(item.createdAt || item.startedAtMs || 0) > createdAt);
                    if (following) { add(before, following, request); continue; }
                }
                add(after, candidates[candidates.length - 1], request);
            }
            const byTime = (left, right) => Number(left.createdAt || 0) - Number(right.createdAt || 0);
            for (const values of [...before.values(), ...after.values()]) values.sort(byTime);
            unplaced.sort(byTime);
            return { before, after, unplaced };
        }

        function renderCodexPermissionList(requests, usedPermissions) {
            return (requests || []).map(request => {
                usedPermissions.add(request.id);
                return renderCodexPermission(request);
            }).join('');
        }
        function formatCodexReset(timestamp) {
            const value = Number(timestamp || 0);
            return value ? new Date(value * 1000).toLocaleString() : '';
        }
        function formatCodexTokens(value) {
            return formatAgentTokens(value);
        }
        function codexStatusItem(label, value) {
            if (value == null || value === '') return '';
            return `<div class="codex-status-item"><div class="codex-status-label">${escapeHtml(label)}</div><div class="codex-status-value">${escapeHtml(value)}</div></div>`;
        }
        function codexRateLimitLabel(window, fallback) {
            const minutes = Number(window?.windowDurationMins || 0);
            if (minutes === 300) return '5h limit';
            if (minutes === 10080) return 'Weekly limit';
            if (minutes > 0 && minutes % 10080 === 0) return `${minutes / 10080}w limit`;
            if (minutes > 0 && minutes % 1440 === 0) return `${minutes / 1440}d limit`;
            if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60}h limit`;
            if (minutes > 0) return `${minutes}m limit`;
            return `${fallback} limit`;
        }
        function codexRateLimitValue(window) {
            if (!window || !Number.isFinite(Number(window.usedPercent))) return '';
            const remaining = Math.max(0, Math.min(100, 100 - Number(window.usedPercent)));
            return `${remaining}% left${window.resetsAt ? ` · resets ${formatCodexReset(window.resetsAt)}` : ''}`;
        }
        function renderCodexRateLimits(item) {
            const legacy = item.rateLimits && typeof item.rateLimits === 'object' ? item.rateLimits : null;
            const byId = item.rateLimitsByLimitId && typeof item.rateLimitsByLimitId === 'object'
                ? item.rateLimitsByLimitId : null;
            const buckets = byId ? Object.entries(byId).map(([limitId, value]) => ({
                ...(value || {}), limitId: value?.limitId || limitId
            })) : [];
            if (!buckets.length && legacy) buckets.push(legacy);
            return buckets.flatMap(bucket => {
                const bucketName = bucket.limitName || (bucket.limitId && bucket.limitId !== 'codex' ? bucket.limitId : '');
                return [['primary', 'Primary'], ['secondary', 'Secondary']].map(([key, fallback]) => {
                    const window = bucket[key];
                    if (!window) return '';
                    const windowLabel = codexRateLimitLabel(window, fallback);
                    const label = bucketName ? `${bucketName} · ${windowLabel}` : windowLabel;
                    return codexStatusItem(label, codexRateLimitValue(window));
                }).filter(Boolean);
            }).join('');
        }
        function renderCodexStatus(item) {
            const account = item.account || {};
            const context = item.context;
            const accountLabel = account.type === 'chatgpt'
                ? [account.email, account.planType].filter(Boolean).join(' · ')
                : account.type === 'apiKey' ? 'API key' : account.type || 'Not signed in';
            const contextLabel = context ? `${context.remainingPercent}% left${context.contextWindow ? ` · ${formatCodexTokens(context.remainingTokens)} / ${formatCodexTokens(context.contextWindow)}` : ''}` : 'Available after the first usage update';
            return `<div class="codex-status-card"><div class="codex-status-title">${escapeHtml(item.title || 'Codex status')}</div><div class="codex-status-grid">
                ${codexStatusItem('Account', accountLabel)}
                ${codexStatusItem('Model', [item.model, item.effort].filter(Boolean).join(' · '))}
                ${renderCodexRateLimits(item)}
                ${codexStatusItem('Context', contextLabel)}
            </div></div>`;
        }
        function renderCodexCompaction(item) {
            const running = item.compactionStatus === 'running';
            const timestamp = Number(item.completedAtMs || item.updatedAt || item.createdAt || 0);
            const date = timestamp > 0 ? new Date(timestamp) : null;
            const time = date && !Number.isNaN(date.getTime())
                ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
            const detail = running ? 'Compacting context…' : ['Completed', time].filter(Boolean).join(' · ');
            return `<div class="codex-compaction-card${running ? ' running' : ''}" data-codex-key="compaction-${escapeHtml(item.id || item.providerId || '')}"><span class="codex-compaction-icon" aria-hidden="true">⇣</span><div><div class="codex-compaction-title">${running ? 'Compacting context' : 'Context compacted'}</div><div class="codex-compaction-meta">${escapeHtml(detail)}</div></div></div>`;
        }
        function renderCodexWarning(item) {
            return `<div class="codex-warning-card" data-codex-key="warning-${escapeHtml(item.id || '')}" role="status"><span class="codex-warning-icon" aria-hidden="true">!</span><div><div class="codex-warning-title">Codex warning</div><div class="codex-warning-text">${codexText(item.text || 'Codex reported a warning.')}</div></div></div>`;
        }
        function renderCodexTool(item, permission = null) {
            const status = codexToolStatus(item);
            const isError = status === 'failed' || Boolean(item.error) || Boolean(item.hasError) || (item.exitCode != null && item.exitCode !== 0);
            const runningClass = status === 'running' ? ' running' : '';
            if (item.name === 'CodexPatch') {
                return `<div class="codex-tool${isError ? ' error' : ''}">${renderCodexPatch(item)}${permission ? renderCodexPermission(permission, true) : ''}</div>`;
            }
            const command = item.name === 'CodexBash' ? item.command : item.title || item.tool || '';
            const icon = item.name === 'CodexBash' ? '>_' : item.name === 'McpTool' ? 'MCP' : item.name === 'Agent' ? 'A' : '•';
            const title = item.name === 'CodexBash' ? 'Command' : item.title || item.name || 'Tool';
            const hasInput = item.input && typeof item.input === 'object' && Object.keys(item.input).length > 0;
            const result = item.result || ((item.name === 'McpTool' || item.name === 'Agent') && hasInput ? codexJson(item.input) : '');
            const duration = status === 'running' ? '' : formatCodexDuration(item.durationMs);
            return `<details class="codex-tool${isError ? ' error' : ''}" data-codex-key="tool-${escapeHtml(item.id || item.providerId || '')}"><summary class="codex-tool-header"><span class="codex-tool-icon">${escapeHtml(icon)}</span><span class="codex-tool-title">${escapeHtml(title)}</span>${command && command !== title ? `<span class="codex-tool-command">${escapeHtml(command)}</span>` : '<span class="codex-tool-command"></span>'}${duration ? `<span class="codex-tool-duration">${escapeHtml(duration)}</span>` : ''}<span class="codex-tool-state${runningClass}">${escapeHtml(status === 'completed' ? '' : status)}</span></summary>${result ? `<div class="codex-tool-body"><pre class="codex-tool-code">${escapeHtml(result)}</pre></div>` : ''}${permission ? renderCodexPermission(permission, true) : ''}</details>`;
        }
        function renderCodexToolGroup(items, permissionById, usedPermissions, turnEnd = null) {
            const running = items.some(item => codexToolStatus(item) === 'running');
            const failed = items.some(item => codexToolStatus(item) === 'failed' || item.error);
            const startedAt = Math.min(...items.map(item => Number(item.startedAtMs || item.createdAt || Date.now())));
            const itemCompletedAt = Math.max(...items.map(item => Number(item.completedAtMs || 0)));
            const storedDuration = Number(turnEnd?.durationMs || 0);
            const completedAt = Number(turnEnd?.createdAt || 0);
            const durationMs = itemCompletedAt >= startedAt ? itemCompletedAt - startedAt : storedDuration > 0 ? storedDuration
                : (!running && completedAt >= startedAt ? completedAt - startedAt : 0);
            const duration = formatCodexDuration(durationMs);
            const tools = items.map(item => {
                const permission = permissionById.get(String(item.providerId || ''));
                if (permission) usedPermissions.add(permission.id);
                return renderCodexTool(item, permission);
            }).join('');
            const label = running ? 'Working' : failed ? 'Work finished with errors' : duration ? `Worked for ${duration}` : 'Worked';
            const key = items.map(item => item.id || item.providerId || '').join('-');
            const allDetailIds = items.filter(item => item.hasDetail).map(item => item.id).filter(Boolean);
            const detailIds = items.filter(codexMessageNeedsDetail).map(item => item.id).filter(Boolean);
            const lazy = detailIds.length
                ? '<div class="codex-lazy-detail">Open to load tool details…</div>' : '';
            return `<details class="codex-work-group" data-codex-key="group-${escapeHtml(key)}"${allDetailIds.length ? ` data-codex-detail-ids="${escapeHtml(allDetailIds.join(','))}"` : ''}><summary>${label} · ${items.length} ${items.length === 1 ? 'tool' : 'tools'}</summary><div class="codex-work-group-body">${tools}${lazy}</div></details>`;
        }
        function isCodexSubagentItem(item, rootThreadId = codexState.threadId) {
            return Boolean(item?.threadId && rootThreadId && item.threadId !== rootThreadId);
        }
        function renderCodexSubagentGroup(threadId, items, permissionById, usedPermissions, standalonePermissions = [], interactive = true, markdownOptions = {}) {
            const turnEnds = items.filter(item => item.kind === 'turn-end');
            const content = items.filter(item => !['reasoning', 'turn-start', 'turn-end'].includes(item.kind));
            const tools = content.filter(item => item.kind === 'tool');
            const messages = content.filter(item => item.kind === 'assistant' || item.kind === 'user');
            const running = tools.some(item => codexToolStatus(item) === 'running')
                || items.filter(item => item.kind === 'turn-start').length > turnEnds.length;
            const startedAt = Math.min(...items.map(item => Number(item.startedAtMs || item.createdAt || Infinity)));
            const completedAt = Math.max(...turnEnds.map(item => Number(item.createdAt || 0)),
                ...content.map(item => Number(item.completedAtMs || item.updatedAt || 0)));
            const duration = formatCodexDuration(Number.isFinite(startedAt) && completedAt >= startedAt
                ? completedAt - startedAt : 0);
            const counts = [];
            if (tools.length) counts.push(`${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`);
            if (messages.length) counts.push(`${messages.length} ${messages.length === 1 ? 'message' : 'messages'}`);
            const label = running ? 'Subagent working' : duration ? `Subagent worked for ${duration}` : 'Subagent worked';
            const needsDetail = items.some(codexMessageNeedsDetail);
            const deferContent = needsDetail && !items.some(item => item.detailLoaded || item.kind === 'question');
            const body = [];
            const permissionLayout = codexPermissionLayout(standalonePermissions, content, threadId);
            if (needsDetail) {
                body.push(`<div class="codex-lazy-detail">${deferContent ? 'Open to load subagent details…' : 'Updating subagent details…'}</div>`);
            }
            for (let i = 0; !deferContent && i < content.length;) {
                const item = content[i];
                body.push(renderCodexPermissionList(permissionLayout.before.get(String(item.id || item.providerId || '')), usedPermissions));
                if (item.kind === 'tool') {
                    const group = [];
                    const turnId = item.turnId;
                    while (i < content.length && content[i].kind === 'tool' && content[i].turnId === turnId) group.push(content[i++]);
                    const turnEnd = turnEnds.find(candidate => candidate.turnId === turnId) || null;
                    for (const groupedItem of group.slice(1)) {
                        body.push(renderCodexPermissionList(permissionLayout.before.get(String(groupedItem.id || groupedItem.providerId || '')), usedPermissions));
                    }
                    body.push(renderCodexToolGroup(group, permissionById, usedPermissions, turnEnd));
                    for (const groupedItem of group) {
                        body.push(renderCodexPermissionList(permissionLayout.after.get(String(groupedItem.id || groupedItem.providerId || '')), usedPermissions));
                    }
                    continue;
                }
                if (item.kind === 'question') {
                    body.push(renderCodexQuestion(item, interactive));
                } else if (item.kind === 'task-plan') {
                    body.push(renderCodexPlan(item));
                } else if (item.kind === 'assistant' || item.kind === 'user') {
                    if (item.text) { const html = renderMarkdown(item.text, markdownOptions); body.push(`<div class="codex-subagent-message${item.kind === 'user' ? ' task' : ''}">${window.gladConversationPages?.body(item, html, interactive) || html}</div>`); }
                } else if (item.text) {
                    const html = codexText(item.text); body.push(`<div class="codex-subagent-message">${window.gladConversationPages?.body(item, html, interactive) || html}</div>`);
                }
                body.push(renderCodexPermissionList(permissionLayout.after.get(String(item.id || item.providerId || '')), usedPermissions));
                i += 1;
            }
            body.push(renderCodexPermissionList(deferContent ? standalonePermissions : permissionLayout.unplaced, usedPermissions));
            const suffix = counts.length ? ` · ${counts.join(' · ')}` : '';
            return `<details class="codex-work-group codex-subagent-group" data-codex-key="subagent-${escapeHtml(threadId)}" data-codex-thread-id="${escapeHtml(threadId)}"><summary>${escapeHtml(label + suffix)}</summary><div class="codex-work-group-body">${body.join('')}</div></details>`;
        }
        function renderCodexMessageTime(item, finalOnly = false) {
            if (!item || (finalOnly && item.streaming)) return '';
            const timestamp = Number(finalOnly ? (item.completedAtMs || item.updatedAt || item.createdAt) : item.createdAt);
            if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
            const date = new Date(timestamp);
            if (Number.isNaN(date.getTime())) return '';
            const label = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            return `<time class="codex-message-time" datetime="${escapeHtml(date.toISOString())}" title="${escapeHtml(date.toLocaleString())}">${escapeHtml(label)}</time>`;
        }
        function renderCodexContextMeter(context) {
            return renderAgentContextMeter(context);
        }
        function renderCodexMessageSkills(item) {
            const skills = Array.isArray(item?.skills) ? item.skills : [];
            if (!skills.length) return '';
            return `<div class="codex-message-skills">${skills.map(skill => `<span class="codex-message-skill" title="${escapeHtml(skill.path || skill.name || '')}">Skill · ${escapeHtml(skill.name || 'unknown')}</span>`).join('')}</div>`;
        }

        function renderComposerSkillPrefix() {
            const container = document.getElementById('composer-skill-prefix');
            if (!container) return;
            const claudeSkill = isClaudeSession() ? selectedClaudeSkill : null;
            const codexSkill = isCodexSession() ? selectedCodexSkill : null;
            const selected = claudeSkill || codexSkill;
            const visible = selected && (isClaudeSession() ? claudeStatus === 'idle' : codexComposerReady());
            const wasVisible = container.classList.contains('active');
            container.classList.toggle('active', Boolean(visible));
            container.innerHTML = visible
                ? `<div class="codex-skill-bubble" role="status" aria-label="Selected skill: ${escapeHtml(selected.name)}"><span class="codex-skill-bubble-name">Skill · ${escapeHtml(selected.name)}</span><button type="button" class="codex-skill-bubble-close" onclick="${claudeSkill ? 'clearClaudeSkillSelection' : 'clearCodexSkillSelection'}()" title="Remove selected skill" aria-label="Remove selected skill">×</button></div>`
                : '';
            if (wasVisible !== Boolean(visible)) updateTerminalControlsHeight();
        }

        function renderCodexMessageAttachments(item) {
            if (!Array.isArray(item.attachments) || !item.attachments.length) return '';
            return `<div class="claude-message-attachments">${item.attachments.map(attachment => `<span class="claude-message-attachment" title="${escapeHtml(attachment.name || 'Attachment')}"><svg class="message-attachment-icon action-icon" aria-hidden="true"><use href="#icon-${attachment.kind === 'file' ? 'file' : 'image'}"></use></svg>${escapeHtml(attachment.name || 'Attachment')}</span>`).join('')}</div>`;
        }
        function renderCodexMessageMeta(item, finalOnly = false, context = null) {
            const time = renderCodexMessageTime(item, finalOnly);
            const meter = renderCodexContextMeter(context);
            return time || meter ? `<div class="codex-message-meta">${time}${meter}</div>` : '';
        }
        function syncCodexDom(current, next) {
            if (!current || !next) return;
            if (gladMarkdownRich.preserveDiagram(current, next)) return;
            if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
                current.replaceWith(next.cloneNode(true));
                return;
            }
            if (current.nodeType === Node.TEXT_NODE) {
                if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
                return;
            }
            const currentKey = current.getAttribute?.('data-codex-key');
            const nextKey = next.getAttribute?.('data-codex-key');
            if (currentKey && nextKey && currentKey !== nextKey) {
                current.replaceWith(next.cloneNode(true));
                return;
            }
            const planFinished = current.classList?.contains('codex-plan-card')
                && current.dataset.planPhase !== next.dataset.planPhase && next.dataset.planPhase !== 'running';
            const preserveOpen = current.tagName === 'DETAILS' && currentKey === nextKey && !planFinished;
            const wasOpen = preserveOpen ? current.open : false;
            for (const attribute of Array.from(current.attributes || [])) {
                if (!next.hasAttribute(attribute.name) && !(preserveOpen && attribute.name === 'open')) current.removeAttribute(attribute.name);
            }
            for (const attribute of Array.from(next.attributes || [])) {
                if (!(preserveOpen && attribute.name === 'open') && current.getAttribute(attribute.name) !== attribute.value) {
                    current.setAttribute(attribute.name, attribute.value);
                }
            }
            if (preserveOpen) current.open = wasOpen;
            const currentChildren = Array.from(current.childNodes);
            const nextChildren = Array.from(next.childNodes);
            const shared = Math.min(currentChildren.length, nextChildren.length);
            for (let i = 0; i < shared; i++) syncCodexDom(currentChildren[i], nextChildren[i]);
            for (let i = current.childNodes.length - 1; i >= nextChildren.length; i--) current.childNodes[i].remove();
            for (let i = shared; i < nextChildren.length; i++) current.appendChild(nextChildren[i].cloneNode(true));
        }
        function renderCodexChat() {
    if (window.gladPresentation?.defer('codex', renderCodexChat)) return;
            if (codexRenderFrame != null) return;
            codexRenderFrame = requestAnimationFrame(() => {
                codexRenderFrame = null;
                if (window.gladPresentation?.defer('codex', renderCodexChat)) return;
                commitCodexChatRender();
                renderCodexQuestionReply();
            });
        }
        function buildCodexConversationHtml(messages = codexMessages, permissions = codexPendingPermissions, state = codexState, markdownOptions = {}) {
            const parts = [];
            parts.push(window.gladConversationPages?.header('codex', messages) || '');
            const { floatingPlan, plansAfterUser, plansBeforeReply, placedPlans } = codexPlanLayout(messages, state.threadId);
            const permissionById = new Map(permissions.map(item => [String(item.id), item]));
            const usedPermissions = new Set();
            const matchedPermissionIds = new Set(messages.filter(item => item.kind === 'tool')
                .map(item => String(item.providerId || '')).filter(id => permissionById.has(id)));
            const standalonePermissions = permissions.filter(item => !matchedPermissionIds.has(String(item.id)));
            const turnEndById = new Map(messages.filter(item => item.kind === 'turn-end' && item.turnId)
                .map(item => [String(item.turnId), item]));
            const lastAssistantByTurn = new Map();
            for (const item of messages) {
                if (item.kind === 'assistant' && item.turnId && !isCodexSubagentItem(item, state.threadId)) {
                    lastAssistantByTurn.set(String(item.turnId), item.id);
                }
            }
            const subagentItems = new Map();
            for (const item of messages) {
                if (!isCodexSubagentItem(item, state.threadId)) continue;
                const threadId = String(item.threadId);
                if (!subagentItems.has(threadId)) subagentItems.set(threadId, []);
                subagentItems.get(threadId).push(item);
            }
            const renderedSubagents = new Set();
            const visible = messages.filter(item => !['reasoning', 'turn-start', 'turn-end'].includes(item.kind)
                && !placedPlans.has(item));
            const rootVisible = visible.filter(item => item !== floatingPlan && !isCodexSubagentItem(item, state.threadId));
            const rootStandalonePermissions = standalonePermissions.filter(item => !item.threadId || String(item.threadId) === String(state.threadId || ''));
            const rootPermissionLayout = codexPermissionLayout(rootStandalonePermissions, rootVisible, state.threadId);
            for (let i = 0; i < visible.length;) {
                const item = visible[i];
                if (item === floatingPlan) { i += 1; continue; }
                if (isCodexSubagentItem(item, state.threadId)) {
                    const threadId = String(item.threadId);
                    if (!renderedSubagents.has(threadId)) {
                        renderedSubagents.add(threadId);
                        const ownedPermissions = standalonePermissions.filter(request => String(request.threadId || '') === threadId);
                        parts.push(renderCodexSubagentGroup(threadId, subagentItems.get(threadId) || [], permissionById, usedPermissions, ownedPermissions, messages === codexMessages, markdownOptions));
                    }
                    i += 1;
                    continue;
                }
                parts.push(renderCodexPermissionList(rootPermissionLayout.before.get(String(item.id || item.providerId || '')), usedPermissions));
                if (item.kind === 'tool') {
                    const tools = [];
                    const turnId = item.turnId;
                    while (i < visible.length && visible[i].kind === 'tool' && visible[i].turnId === turnId) tools.push(visible[i++]);
                    for (const groupedItem of tools.slice(1)) {
                        parts.push(renderCodexPermissionList(rootPermissionLayout.before.get(String(groupedItem.id || groupedItem.providerId || '')), usedPermissions));
                    }
                    parts.push(renderCodexToolGroup(tools, permissionById, usedPermissions,
                        turnEndById.get(String(turnId || ''))));
                    for (const groupedItem of tools) {
                        parts.push(renderCodexPermissionList(rootPermissionLayout.after.get(String(groupedItem.id || groupedItem.providerId || '')), usedPermissions));
                    }
                    continue;
                }
                if (item.kind === 'assistant') {
                    if (plansBeforeReply.has(item)) parts.push(renderCodexPlan(plansBeforeReply.get(item)));
                    const turnId = String(item.turnId || '');
                    const turnEnd = turnEndById.get(turnId);
                    const context = lastAssistantByTurn.get(turnId) === item.id ? turnEnd?.context : null;
                    const html = renderMarkdown(item.text || '', markdownOptions);
                    const copyBtn = `<button type="button" class="msg-copy-btn" data-copy-message aria-label="Copy message" title="Copy message"></button>`;
                    parts.push(`<div class="codex-message-block assistant" data-codex-key="message-${escapeHtml(item.id || '')}"><div class="codex-message assistant claude-md">${copyBtn}${window.gladConversationPages?.body(item, html, messages === codexMessages) || html}</div>${renderCodexMessageMeta(item, true, context)}</div>`);
                }
                else if (item.kind === 'user') {
                    const html = renderMarkdown(item.text || '', markdownOptions);
                    const copyBtn = `<button type="button" class="msg-copy-btn" data-copy-message aria-label="Copy message" title="Copy message"></button>`;
                    parts.push(`<div class="codex-message-block user" data-codex-key="message-${escapeHtml(item.id || '')}">${renderCodexMessageSkills(item)}<div class="codex-message user claude-md">${copyBtn}${window.gladConversationPages?.body(item, html, messages === codexMessages) || html}${renderCodexMessageAttachments(item)}</div>${renderCodexMessageMeta(item)}</div>`);
                }
                else if (item.kind === 'question') parts.push(renderCodexQuestion(item, messages === codexMessages));
                else if (item.kind === 'task-plan') parts.push(renderCodexPlan(item));
                else if (item.kind === 'compaction') parts.push(renderCodexCompaction(item));
                else if (item.kind === 'status') parts.push(renderCodexStatus(item));
                else if (item.kind === 'event' && item.level === 'warning') { const html = renderCodexWarning(item); parts.push(window.gladConversationPages?.body(item, html, messages === codexMessages) || html); }
                else { const html = codexText(item.text); parts.push(`<div class="codex-message ${escapeHtml(item.level === 'error' ? 'event error' : item.kind || 'event')}">${window.gladConversationPages?.body(item, html, messages === codexMessages) || html}</div>`); }
                if (plansAfterUser.has(item)) parts.push(renderCodexPlan(plansAfterUser.get(item)));
                parts.push(renderCodexPermissionList(rootPermissionLayout.after.get(String(item.id || item.providerId || '')), usedPermissions));
                i += 1;
            }
            parts.push(renderCodexPermissionList(rootPermissionLayout.unplaced, usedPermissions));
            for (const request of permissions) if (!usedPermissions.has(request.id)) parts.push(renderCodexPermission(request));
            const working = `<div class="codex-working-indicator" role="status" aria-label="Codex is working" title="Codex is working"${state.status === 'running' ? '' : ' style="display:none"'}></div>`;
            const expandPlan = messages === codexMessages && document.getElementById('codex-chat-container')?.clientWidth >= 640;
            const dock = `<div class="codex-plan-dock${floatingPlan ? ' has-plan' : ''}">${floatingPlan ? renderCodexPlan(floatingPlan, true, expandPlan) : working}</div>`;
            const emptyState = state.status === 'running'
                ? 'Codex is generating a response…' : 'Send a message to start Codex.';
            return `<div class="codex-conversation">${dock}${parts.join('') || (floatingPlan ? '' : `<div class="codex-message event">${emptyState}</div>`)}</div>`;
        }

        function commitCodexChatRender() {
            const container = document.getElementById('codex-chat-container');
            if (!container) return;
            const wasEmpty = !container.firstElementChild;
            const previousScrollTop = container.scrollTop;
            const distanceFromBottom = container.scrollHeight - container.clientHeight - previousScrollTop;
            const shouldStickToBottom = wasEmpty || distanceFromBottom <= 64;
            const template = document.createElement('template');
            template.innerHTML = buildCodexConversationHtml();
            const next = template.content.firstElementChild;
            const current = container.firstElementChild;
            if (!current) container.appendChild(next);
            else syncCodexDom(current, next);
            renderComposerSkillPrefix();
            container.scrollTop = shouldStickToBottom ? container.scrollHeight : previousScrollTop;
            gladMarkdownRich.renderDiagrams(container);
            window.gladMarkdownHighlight?.highlightContainer(container);
        }

        function installCodexLazyDetailHandler() {
            const container = document.getElementById('codex-chat-container');
            if (!container || container.dataset.lazyDetailHandler === 'true') return;
            container.dataset.lazyDetailHandler = 'true';
            installCodexQuestionHandlers(container);
            container.addEventListener('click', event => {
                const group = event.target.closest('summary')?.parentElement;
                if (group instanceof HTMLDetailsElement && group.classList.contains('codex-work-group') && !group.open) codexDetailRetryGroups.add(group);
            });
            container.addEventListener('toggle', handleCodexLazyToggle, true);
        }

        function handleCodexLazyToggle(event) {
            const group = event.target;
            if (!(group instanceof HTMLDetailsElement) || !group.open || !group.classList.contains('codex-work-group')) return;
            const retry = codexDetailRetryGroups.has(group);
            codexDetailRetryGroups.delete(group);
            const threadId = group.dataset.codexThreadId || '';
            const ids = String(group.dataset.codexDetailIds || '').split(',').filter(Boolean)
                .filter(id => codexMessageNeedsDetail(codexMessages.find(item => item.id === id)));
            if (threadId && codexMessages.some(item => item.threadId === threadId && codexMessageNeedsDetail(item))) {
                void requestCodexDetails({ threadId, retry });
            }
            else if (ids.length) void requestCodexDetails({ ids, retry });
        }

        function requestCodexDetails({ ids = [], threadId = '', retry = false } = {}) {
            if (currentSocket?.readyState !== 1) return Promise.resolve(false);
            const normalizedIds = Array.from(new Set(ids.map(value => String(value || '')).filter(Boolean))).sort();
            const key = threadId ? `thread:${threadId}` : `ids:${normalizedIds.join(',')}`;
            const failureKeys = [...normalizedIds.map(id => `id:${id}`), ...(threadId ? [`thread:${threadId}`] : [])];
            for (const id of normalizedIds) {
                const item = codexMessages.find(item => String(item.id) === id);
                if (item?.threadId) failureKeys.push(`thread:${item.threadId}`);
            }
            if (retry) for (const failed of failureKeys) codexDetailFailures.delete(failed);
            if (failureKeys.some(failed => codexDetailFailures.has(failed))) return Promise.resolve(false);
            for (const pending of codexDetailRequests.values()) {
                if (pending.key === key) return pending.promise;
            }
            const requestId = `detail-${++codexDetailRequestSeq}`;
            let resolveRequest;
            const promise = new Promise(resolve => { resolveRequest = resolve; });
            const timer = setTimeout(() => {
                const pending = codexDetailRequests.get(requestId);
                if (!pending) return;
                codexDetailRequests.delete(requestId);
                pending.resolve(false);
            }, 15000);
            codexDetailRequests.set(requestId, { key, ids: normalizedIds, threadId, promise, resolve: resolveRequest, timer });
            currentSocket.send(JSON.stringify({
                type: 'codex-detail-request',
                requestId,
                ...(threadId ? { threadId } : { ids: normalizedIds })
            }));
            return promise;
        }

        function handleCodexCommandError(message) {
            if (message.commandRejected && message.requestType === 'codex-detail-request') {
                const pending = codexDetailRequests.get(message.requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    codexDetailRequests.delete(message.requestId);
                    for (const id of pending.ids || []) codexDetailFailures.add(`id:${id}`);
                    if (pending.threadId) codexDetailFailures.add(`thread:${pending.threadId}`);
                    pending.resolve(false);
                }
            }
            if (message.requestType === 'codex-status') codexStatusPending = false;
            showAppToast(message.message || message.error || 'Codex request failed.');
        }

        function applyCodexDetailResponse(response) {
            const pending = codexDetailRequests.get(response.requestId);
            if (!pending) return;
            const detail = response.detail || {};
            for (const message of detail.messages || []) {
                const index = codexMessages.findIndex(item => item.id === message.id);
                if (index >= 0) codexMessages[index] = { ...codexMessages[index], ...message, detailLoaded: true };
                else codexMessages.push({ ...message, detailLoaded: true });
                codexDetailRevisions.set(String(message.id), Number(message.updatedAt || message.createdAt || 0));
            }
            clearTimeout(pending.timer);
            codexDetailRequests.delete(response.requestId);
            pending.resolve(true);
            renderCodexChat();
        }

        function codexDetailIsOpen(message) {
            if (!message?.id) return false;
            const container = document.getElementById('codex-chat-container');
            if (!container) return false;
            if (isCodexSubagentItem(message)) {
                return Array.from(container.querySelectorAll('.codex-subagent-group[open]'))
                    .some(group => group.dataset.codexKey === `subagent-${message.threadId}`);
            }
            return Array.from(container.querySelectorAll('.codex-work-group[open][data-codex-detail-ids]'))
                .some(group => String(group.dataset.codexDetailIds || '').split(',').includes(String(message.id)));
        }

        function scheduleCodexDetailRefresh(message) {
            if (!message || !codexDetailIsOpen(message)) return;
            if (!message.id || (!message.detailLoaded && !isCodexSubagentItem(message))) return;
            codexDetailRefreshIds.add(String(message.id));
            clearTimeout(codexDetailRefreshTimer);
            codexDetailRefreshTimer = setTimeout(() => {
                const ids = Array.from(codexDetailRefreshIds);
                codexDetailRefreshIds.clear();
                if (ids.length) void requestCodexDetails({ ids });
            }, 300);
        }

        function applyCodexState(state = {}, options = {}) {
            if (Object.prototype.hasOwnProperty.call(state, 'lastSpeed')) updateSessionSpeed(activeSessionId, state.lastSpeed);
            codexState = { ...codexState, ...state };
            if (codexModelCandidate === codexState.model && !codexFastSwitchPending && state.serviceTier !== undefined) {
                codexModelFastCandidate = state.serviceTier === 'priority';
            }
            if (typeof syncComposerSendState === 'function') {
                syncComposerSendState({ acknowledgeProviderState: Boolean(options.providerStateReceived) });
            }
            const permission = document.getElementById('codex-permission-select');
            if (permission) {
                const defaultOption = permission.querySelector('option[value="default"]');
                const labels = { untrusted: 'Untrusted', 'on-request': 'On request', never: 'Never ask' };
                if (defaultOption) defaultOption.textContent = codexState.effectivePermissionMode
                    ? `Default (${labels[codexState.effectivePermissionMode] || codexState.effectivePermissionMode})`
                    : 'Default';
                permission.value = codexState.permissionMode || 'default';
            }
            const sandbox = document.getElementById('codex-sandbox-select');
            if (sandbox) {
                const defaultOption = sandbox.querySelector('option[value="default"]');
                const labels = { 'read-only': 'Read only', 'workspace-write': 'Workspace write', 'danger-full-access': 'Full access' };
                if (defaultOption) defaultOption.textContent = codexState.effectiveSandboxMode
                    ? `Default (${labels[codexState.effectiveSandboxMode] || codexState.effectiveSandboxMode})`
                    : 'Default';
                sandbox.value = codexState.sandboxMode || 'default';
            }
            const modelButton = document.getElementById('codex-model-btn');
            if (modelButton) setActionButtonLabel(modelButton, codexState.serviceTier === 'priority' ? 'Model · Fast' : 'Model');
            const abort = document.getElementById('codex-abort-btn');
            if (abort) {
                abort.disabled = !codexState.canAbort;
                setActionButtonLabel(abort, codexState.aborting ? 'Aborting…' : 'Abort');
            }
            const compact = document.getElementById('codex-compact-btn');
            if (compact) { compact.disabled = !codexState.canCompact; setActionButtonLabel(compact, codexState.compacting ? 'Compacting' : 'Compact'); }
            const skills = document.getElementById('codex-skills-btn');
            if (skills) { skills.disabled = !codexReadyForInput(); skills.classList.toggle('primary', Boolean(selectedCodexSkill)); }
            const resume = document.getElementById('codex-resume-btn');
            if (resume) resume.disabled = !codexReadyForInput();
            const fork = document.getElementById('codex-fork-btn');
            if (fork) fork.disabled = !codexReadyForInput();
            renderCodexStateBar();
            renderCodexModelPanel();
            renderCodexChat();
        }

        function renderCodexStateBar() {
            const el = document.getElementById('codex-state-bar');
            if (!el) return;
            const pending = Number(codexState.pendingPermissionCount || codexPendingPermissions.filter(item => item.status === 'pending').length) || 0;
            const subagents = Number(codexState.activeSubagentCount || 0) || 0;
            const parts = [];
            const attention = [];
            const questions = codexMessages.filter(item => item.kind === 'question' && item.questionStatus === 'pending').length;
            if (questions) attention.push(`<button type="button" class="session-attention-pill approval" onclick="jumpToCodexQuestion()" aria-label="Jump to pending question">? ${questions} awaiting answer ↓</button>`);
            if (codexState.aborting) parts.push('<span class="claude-state-pill warn">Stopping Codex…</span>');
            else if (codexState.forking || codexForkInFlight) parts.push('<span class="claude-state-pill">Forking conversation…</span>');
            else if (codexState.resuming || codexResumeInFlight) parts.push('<span class="claude-state-pill">Resuming conversation…</span>');
            if (pending) attention.push(`<button type="button" class="session-attention-pill approval codex-approval-jump" onclick="jumpToCodexApproval()" title="Jump to pending approval" aria-label="Jump to pending approval"><span aria-hidden="true">!</span>${pending} approval${pending === 1 ? '' : 's'}<span aria-hidden="true">↓</span></button>`);
            if (subagents) attention.push(`<button type="button" class="session-attention-pill subagent codex-subagent-jump" onclick="jumpToActiveCodexSubagent()" title="Jump to active subagent" aria-label="Jump to active subagent"><span aria-hidden="true">↳</span>${subagents} subagent${subagents === 1 ? '' : 's'} running</button>`);
            el.innerHTML = parts.join('');
            el.style.display = parts.length ? 'flex' : 'none';
            renderSessionAttention(attention);
        }

        function jumpToActiveCodexSubagent(retry = true) {
            const groups = Array.from(document.getElementById('codex-chat-container')?.querySelectorAll('.codex-subagent-group') || []);
            const activeThreadIds = Array.isArray(codexState.activeSubagentThreadIds)
                ? codexState.activeSubagentThreadIds.map(value => String(value || '')).filter(Boolean)
                : [];
            const latestActiveThreadId = activeThreadIds[activeThreadIds.length - 1] || '';
            let target = latestActiveThreadId
                ? groups.find(group => group.dataset.codexThreadId === latestActiveThreadId) || null
                : null;
            // Keep compatibility with older Glad servers that only report a count.
            if (!activeThreadIds.length) target = groups[groups.length - 1] || null;
            if (!target) {
                if (!retry) return false;
                commitCodexChatRender();
                requestAnimationFrame(() => jumpToActiveCodexSubagent(false));
                return false;
            }
            target.open = true;
            target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            target.classList.remove('codex-approval-focus');
            void target.offsetWidth;
            target.classList.add('codex-approval-focus');
            setTimeout(() => target.classList.remove('codex-approval-focus'), 1800);
            return true;
        }

        function jumpToCodexApproval() {
            const pending = codexPendingPermissions.filter(item => item && item.status === 'pending');
            if (!pending.length) return false;
            const request = pending[codexApprovalJumpIndex % pending.length];
            codexApprovalJumpIndex = (codexApprovalJumpIndex + 1) % pending.length;
            void loadAndFocusCodexApproval(request);
            return true;
        }

        async function loadAndFocusCodexApproval(request) {
            const sessionId = activeSessionId;
            const permissionId = String(request?.id || '');
            const message = codexMessages.find(item => String(item.providerId || item.id || '') === permissionId);
            if (message && codexMessageNeedsDetail(message)) {
                if (isCodexSubagentItem(message)) await requestCodexDetails({ threadId: String(message.threadId) });
                else await requestCodexDetails({ ids: [String(message.id)] });
            }
            requestAnimationFrame(() => {
                if (activeSessionId === sessionId && codexPendingPermissions.some(item => String(item.id) === permissionId && item.status === 'pending')) {
                    focusCodexApproval(permissionId);
                }
            });
        }

        function focusCodexApproval(permissionId, retry = true) {
            const target = Array.from(document.getElementById('codex-chat-container')?.querySelectorAll('[data-codex-permission-id]') || [])
                .find(element => element.dataset.codexPermissionId === permissionId);
            if (!target) {
                if (!retry) return false;
                commitCodexChatRender();
                requestAnimationFrame(() => focusCodexApproval(permissionId, false));
                return false;
            }

            if (target.tagName === 'DETAILS') target.open = true;
            for (let parent = target.parentElement; parent; parent = parent.parentElement) {
                if (parent.tagName === 'DETAILS') parent.open = true;
            }
            target.classList.remove('codex-approval-focus');
            void target.offsetWidth;
            target.classList.add('codex-approval-focus');
            target.setAttribute('tabindex', '-1');
            target.focus({ preventScroll: true });
            target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            setTimeout(() => target.classList.remove('codex-approval-focus'), 1800);
            return true;
        }

        function toggleCodexModelPanel() {
            codexModelPanelOpen = !codexModelPanelOpen;
            codexResumePanelOpen = false;
            codexForkPanelOpen = false;
            codexPromptPanelOpen = false;
            codexSkillPanelOpen = false;
            codexModelCandidate = codexState.model || codexState.models?.[0]?.id || null;
            codexModelFastCandidate = codexState.serviceTier === 'priority';
            document.getElementById('codex-resume-panel').classList.remove('active');
            document.getElementById('codex-fork-panel').classList.remove('active');
            document.getElementById('codex-prompt-panel').classList.remove('active');
            document.getElementById('codex-skill-panel').classList.remove('active');
            renderCodexModelPanel();
            updateTerminalControlsHeight();
        }

        function renderCodexModelPanel() {
            const panel = document.getElementById('codex-model-panel');
            if (!panel) return;
            panel.classList.toggle('active', codexModelPanelOpen);
            if (!codexModelPanelOpen) { panel.innerHTML = ''; return; }
            const models = codexState.models || [];
            const candidate = models.find(item => item.id === codexModelCandidate) || models.find(item => item.id === codexState.model) || models[0];
            if (!candidate) { panel.innerHTML = '<div class="claude-resume-meta" style="padding:12px;">Loading models...</div>'; return; }
            codexModelCandidate = candidate.id;
            const efforts = (candidate.efforts?.length ? candidate.efforts : [candidate.defaultEffort || 'medium'])
                .map(codexEffortValue).filter(Boolean);
            const fast = candidate.fastServiceTier === 'priority'
                ? `<div class="codex-fast-setting"><div><strong>Fast</strong><span>Higher usage · applies next turn</span></div><button id="codex-fast-switch" type="button" class="codex-fast-switch" role="switch" aria-label="Fast mode" aria-checked="${codexModelFastCandidate}" onclick="toggleCodexFast()"${codexFastSwitchPending ? ' disabled' : ''}></button></div>` : '';
            panel.innerHTML = `<div class="codex-picker-column">${models.map(item => `<button class="codex-picker-option${item.id === candidate.id ? ' selected' : ''}" onclick="selectCodexModelCandidate(decodePathValue('${encodePathValue(item.id)}'))">${escapeHtml(item.label || item.id)}</button>`).join('')}</div><div class="codex-picker-column">${efforts.map(effort => `<button class="codex-picker-option${candidate.id === codexState.model && effort === codexState.effort ? ' selected' : ''}" onclick="chooseCodexModelEffort(decodePathValue('${encodePathValue(candidate.id)}'), decodePathValue('${encodePathValue(effort)}'))">${escapeHtml(effort)}</button>`).join('')}</div>${fast}`;
        }

        function codexEffortValue(value) {
            if (value && typeof value === 'object') {
                return String(value.reasoningEffort || value.reasoning_effort || value.value || value.id || '');
            }
            return String(value || '');
        }

        function selectCodexModelCandidate(model) {
            if (model !== codexModelCandidate) {
                codexModelFastCandidate = model === codexState.model && codexState.serviceTier === 'priority';
            }
            codexModelCandidate = model;
            renderCodexModelPanel();
        }
        async function toggleCodexFast() {
            const candidate = (codexState.models || []).find(item => item.id === codexModelCandidate);
            if (candidate?.fastServiceTier !== 'priority' || codexFastSwitchPending) return;
            codexModelFastCandidate = !codexModelFastCandidate;
            if (candidate.id !== codexState.model) { renderCodexModelPanel(); return; }
            const sessionId = activeSessionId;
            const previousTier = codexState.serviceTier || 'default';
            const serviceTier = codexModelFastCandidate ? 'priority' : 'default';
            codexFastSwitchPending = true;
            applyCodexState({ serviceTier });
            const saved = await sendCodexSettings({ serviceTier });
            if (activeSessionId !== sessionId) return;
            codexFastSwitchPending = false;
            if (!saved && codexState.model === candidate.id) applyCodexState({ serviceTier: previousTier });
            else renderCodexModelPanel();
        }
        function chooseCodexModelEffort(model, effort) {
            const candidate = (codexState.models || []).find(item => item.id === model);
            const serviceTier = candidate?.fastServiceTier === 'priority' && codexModelFastCandidate ? 'priority' : 'default';
            codexModelPanelOpen = false;
            applyCodexState({ model, effort, serviceTier });
            void sendCodexSettings({ model, effort, serviceTier });
            updateTerminalControlsHeight();
        }

        function applyCodexEvent(event) {
            if (window.gladConversationPages) event = window.gladConversationPages.prepareEvent(activeSessionId, event);
            if (!event) return;
            if (event.type === 'session-renamed') { applySessionName(activeSessionId, event.name); return; }
            let statePatch = event.state || null;
            if (event.type === 'message' && event.message) {
                codexMessages.push(event.message);
                scheduleCodexDetailRefresh(event.message);
            }
            else if (event.type === 'message-updated' && event.message) {
                const i = codexMessages.findIndex(item => item.id === event.message.id);
                if (i >= 0) {
                    const existing = codexMessages[i];
                    codexMessages[i] = existing.detailLoaded
                        ? { ...existing, ...event.message, detailLoaded: true }
                        : event.message;
                    scheduleCodexDetailRefresh(codexMessages[i]);
                } else codexMessages.push(event.message);
            }
            else if (event.type === 'history-reset') {
                codexDetailFailures.clear();
                codexMessages = event.messages || [];
                codexDetailRevisions.clear();
                clearTimeout(codexDetailRefreshTimer);
                codexDetailRefreshTimer = null;
                codexDetailRefreshIds.clear();
                for (const pending of codexDetailRequests.values()) {
                    clearTimeout(pending.timer);
                    pending.resolve(false);
                }
                codexDetailRequests.clear();
                document.getElementById('codex-chat-container')?.replaceChildren();
            }
            else if (event.type === 'permission-request' && event.request) {
                codexPendingPermissions = [...codexPendingPermissions.filter(item => item.id !== event.request.id), event.request];
            }
            else if (event.type === 'permission-updated' && event.request) {
                codexPendingPermissions = codexPendingPermissions.map(item => item.id === event.request.id ? event.request : item);
            }
            if (event.type === 'permission-request' || event.type === 'permission-updated') {
                const pendingPermissionCount = codexPendingPermissions.filter(item => item.status === 'pending').length;
                statePatch = { ...(statePatch || {}), pendingPermissionCount };
                if (event.type === 'permission-request' && pendingPermissionCount > 0) statePatch.status = 'waiting_approval';
                if (event.type === 'permission-updated' && pendingPermissionCount === 0
                    && (statePatch.status || codexState.status) === 'waiting_approval') statePatch.status = 'running';
            }
            if (statePatch) applyCodexState(statePatch, { providerStateReceived: Boolean(event.state) });
            else renderCodexChat();
        }

        function sendCodexSettings(settings) {
            const sessionId = activeSessionId;
            if (!sessionId) return Promise.resolve(false);
            const sequence = ++codexSettingsRequestSequence;
            const save = async () => {
                try {
                    const response = await fetchWithTimeout(`/api/sessions/${sessionId}/codex-settings`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(settings)
                    }, 15000);
                    const data = await response.json();
                    if (!response.ok || !data.success) throw new Error(data.error || 'Could not save Codex settings');
                    if (activeSessionId === sessionId && sequence === codexSettingsRequestSequence && data.state) {
                        applyCodexState(data.state, { providerStateReceived: true });
                    }
                    return true;
                } catch (error) {
                    showAppToast(error.message || 'Could not save Codex settings');
                    return false;
                }
            };
            codexSettingsSaveQueue = codexSettingsSaveQueue.then(save, save);
            return codexSettingsSaveQueue;
        }
        function updateCodexSettingsFromControls() {
            const permissionMode = document.getElementById('codex-permission-select').value;
            const sandboxMode = document.getElementById('codex-sandbox-select').value;
            applyCodexState({ permissionMode, sandboxMode });
            void sendCodexSettings({ permissionMode, sandboxMode });
        }
        async function saveCodexGlobalDefaults() {
            const sessionId = activeSessionId;
            if (!sessionId) return false;
            const permission = codexState.permissionMode && codexState.permissionMode !== 'default'
                ? codexState.permissionMode : codexState.effectivePermissionMode;
            const sandbox = codexState.sandboxMode && codexState.sandboxMode !== 'default'
                ? codexState.sandboxMode : codexState.effectiveSandboxMode;
            const summary = `${codexState.model || 'current model'} / ${codexState.effort || 'current effort'} / ${codexState.serviceTier === 'priority' ? 'Fast' : 'Standard'}, ${sandbox || 'current sandbox'}, ${permission || 'current approval policy'}`;
            if (!confirm(`Set these as Codex global defaults for all new Codex sessions?\n\n${summary}`)) return false;
            const button = document.getElementById('codex-global-defaults-btn');
            if (button) button.disabled = true;
            try {
                const response = await fetchWithTimeout(`/api/sessions/${sessionId}/codex-global-defaults`, {
                    method: 'POST'
                }, 15000);
                const data = await response.json();
                if (!response.ok || !data.success) throw new Error(data.error || 'Could not update Codex global defaults');
                showAppToast('Codex global defaults updated');
                return true;
            } catch (error) {
                showAppToast(error.message || 'Could not update Codex global defaults');
                return false;
            } finally {
                if (button && activeSessionId === sessionId) button.disabled = false;
            }
        }
        function abortCodexSession() {
            if (!codexState.canAbort || codexState.aborting || currentSocket?.readyState !== 1) return false;
            currentSocket.send(JSON.stringify({ type: 'codex-abort' }));
            applyCodexState({ aborting: true, canAbort: false });
            return true;
        }
        function flushPendingCodexStatus(socket = currentSocket) {
            if (!codexStatusPending || socket !== currentSocket || socket?.readyState !== 1) return false;
            codexStatusPending = false;
            socket.send(JSON.stringify({ type: 'codex-status' }));
            return true;
        }
        function requestCodexStatus() {
            codexStatusPending = true;
            return flushPendingCodexStatus();
        }
        function compactCodexContext() {
            if (!codexState.canCompact || currentSocket?.readyState !== 1) return false;
            currentSocket.send(JSON.stringify({ type: 'codex-compact' }));
            applyCodexState({ canCompact: false, compacting: true });
            return true;
        }
        function respondCodexPermission(id, decision) { if (currentSocket?.readyState === 1) currentSocket.send(JSON.stringify({ type: 'codex-permission', id, decision })); }
        async function toggleCodexResumePanel() {
            if (!codexReadyForInput()) return;
            const panel = document.getElementById('codex-resume-panel');
            const retryAfterFailure = panel.dataset.resumeError === 'true';
            codexResumePanelOpen = retryAfterFailure ? true : !codexResumePanelOpen;
            delete panel.dataset.resumeError;
            codexModelPanelOpen = false;
            codexForkPanelOpen = false;
            codexPromptPanelOpen = false;
            codexSkillPanelOpen = false;
            document.getElementById('codex-model-panel').classList.remove('active');
            document.getElementById('codex-fork-panel').classList.remove('active');
            document.getElementById('codex-prompt-panel').classList.remove('active');
            document.getElementById('codex-skill-panel').classList.remove('active');
            panel.classList.toggle('active', codexResumePanelOpen);
            updateTerminalControlsHeight();
            if (!codexResumePanelOpen) { cancelCodexThreadPicker(panel); return; }
            await loadCodexThreadPanel(panel, 'resume');
        }
        async function toggleCodexForkPanel() {
            if (!codexReadyForInput()) return;
            codexForkPanelOpen = !codexForkPanelOpen;
            codexModelPanelOpen = false;
            codexResumePanelOpen = false;
            codexPromptPanelOpen = false;
            codexSkillPanelOpen = false;
            document.getElementById('codex-model-panel').classList.remove('active');
            document.getElementById('codex-resume-panel').classList.remove('active');
            document.getElementById('codex-prompt-panel').classList.remove('active');
            document.getElementById('codex-skill-panel').classList.remove('active');
            const panel = document.getElementById('codex-fork-panel');
            panel.classList.toggle('active', codexForkPanelOpen);
            updateTerminalControlsHeight();
            if (!codexForkPanelOpen) { cancelCodexThreadPicker(panel); return; }
            await loadCodexThreadPanel(panel, 'fork');
        }
        function formatCodexPromptTime(timestamp) {
            const value = Number(timestamp || 0);
            if (!value) return '';
            const date = new Date(value);
            return Number.isNaN(date.getTime()) ? '' : date.toLocaleString([], {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
            });
        }
        function renderCodexPromptPanel(error = '') {
            const panel = document.getElementById('codex-prompt-panel');
            if (!panel) return;
            const previousScrollTop = panel.scrollTop;
            panel.classList.toggle('active', codexPromptPanelOpen);
            if (!codexPromptPanelOpen) return;
            const countLabel = codexPromptTotal ? `${codexPromptItems.length} / ${codexPromptTotal}${codexPromptTotal >= 200 ? ' max' : ''}` : '';
            const items = codexPromptItems.map((item, index) => {
                const expanded = codexExpandedPrompts.has(index);
                return `<div class="codex-prompt-item"><button type="button" class="codex-prompt-text${expanded ? ' expanded' : ''}" onclick="toggleCodexPromptExpanded(${index})" title="${expanded ? 'Collapse prompt' : 'Expand prompt'}">${escapeHtml(item.text || '')}</button><div class="codex-prompt-actions"><span class="codex-prompt-time">${escapeHtml(formatCodexPromptTime(item.createdAt))}</span><button type="button" class="small-btn codex-prompt-copy" data-codex-prompt-copy="${index}" onclick="copyCodexPrompt(${index})">Copy</button></div></div>`;
            }).join('');
            const empty = !items && !codexPromptLoading && !error
                ? '<div class="claude-resume-meta" style="padding:12px;">No text prompts found for this folder.</div>' : '';
            const footer = codexPromptHasMore || codexPromptLoading
                ? `<div class="codex-prompt-footer"><button type="button" class="small-btn primary" onclick="loadMoreCodexPrompts()"${codexPromptLoading ? ' disabled' : ''}>${codexPromptLoading ? 'Loading…' : 'Load more'}</button></div>` : '';
            panel.innerHTML = `<div class="codex-prompt-header"><span>Prompt history</span><span>${escapeHtml(countLabel)}</span></div>${error ? `<div class="claude-resume-meta" style="padding:12px;color:#ff6b61;">${escapeHtml(error)}</div>` : ''}${items}${empty}${footer}`;
            panel.scrollTop = previousScrollTop;
            updateTerminalControlsHeight();
        }
        async function toggleCodexPromptPanel() {
            codexPromptPanelOpen = !codexPromptPanelOpen;
            codexModelPanelOpen = false;
            codexResumePanelOpen = false;
            codexForkPanelOpen = false;
            codexSkillPanelOpen = false;
            document.getElementById('codex-model-panel').classList.remove('active');
            document.getElementById('codex-resume-panel').classList.remove('active');
            document.getElementById('codex-fork-panel').classList.remove('active');
            document.getElementById('codex-skill-panel').classList.remove('active');
            if (!codexPromptPanelOpen) {
                document.getElementById('codex-prompt-panel').classList.remove('active');
                updateTerminalControlsHeight();
                return;
            }
            codexPromptItems = [];
            codexPromptNextOffset = 0;
            codexPromptHasMore = false;
            codexPromptTotal = 0;
            codexExpandedPrompts = new Set();
            renderCodexPromptPanel();
            await loadMoreCodexPrompts();
        }
        async function loadMoreCodexPrompts() {
            if (codexPromptLoading || !codexPromptPanelOpen || codexPromptNextOffset >= 200) return;
            codexPromptLoading = true;
            renderCodexPromptPanel();
            try {
                const res = await fetchWithTimeout(`/api/sessions/${activeSessionId}/codex-prompts?offset=${codexPromptNextOffset}&limit=30`, {}, 60000);
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load prompt history');
                codexPromptItems.push(...(data.items || []));
                codexPromptNextOffset = Number(data.nextOffset || codexPromptItems.length);
                codexPromptHasMore = Boolean(data.hasMore) && codexPromptNextOffset < 200;
                codexPromptTotal = Math.min(200, Number(data.total || codexPromptItems.length));
                codexPromptLoading = false;
                renderCodexPromptPanel();
            } catch (error) {
                codexPromptLoading = false;
                renderCodexPromptPanel(error.message);
            }
        }
        function toggleCodexPromptExpanded(index) {
            if (codexExpandedPrompts.has(index)) codexExpandedPrompts.delete(index);
            else codexExpandedPrompts.add(index);
            renderCodexPromptPanel();
        }
        async function copyCodexPrompt(index) {
            const prompt = codexPromptItems[index]?.text;
            if (!prompt) return;
            try {
                await copyTextToClipboard(prompt);
                const button = document.querySelector(`[data-codex-prompt-copy="${index}"]`);
                if (!button) return;
                button.textContent = 'Copied';
                setTimeout(() => { if (button.isConnected) button.textContent = 'Copy'; }, 1200);
            } catch (_) {
                showAppToast('Copy failed.', 'error');
            }
        }

        const CODEX_RECENT_SKILLS_KEY = 'glad.codex.recentSkills';

        function codexSkillIdentity(skill) {
            return `${String(skill?.name || '')}\n${String(skill?.path || '')}`;
        }

        function codexSkillDisplayName(skill) {
            return String(skill?.interface?.displayName || skill?.name || 'Unknown skill');
        }

        function codexSkillDescription(skill) {
            return String(skill?.interface?.shortDescription || skill?.shortDescription || skill?.description || '');
        }

        function codexSkillDirectory(skill) {
            const path = String(skill?.path || '').replace(/\\/g, '/');
            const separator = path.lastIndexOf('/');
            const directory = separator > 0 ? path.slice(0, separator) : path;
            const skillRoot = directory.toLowerCase().lastIndexOf('/skills/');
            return skillRoot >= 0 ? directory.slice(skillRoot + '/skills/'.length) : directory.split('/').filter(Boolean).pop() || directory;
        }

        function codexSkillSource(skill) {
            const scope = String(skill?.scope || '').toLowerCase();
            const path = String(skill?.path || '').replace(/\\/g, '/').toLowerCase();
            if (['repo', 'project', 'workspace'].includes(scope)) return { group: 'project', label: 'Project' };
            if (['user', 'personal'].includes(scope)) return { group: 'personal', label: 'Personal' };
            if (scope === 'plugin') return { group: 'other', label: 'Plugin' };
            if (['system', 'admin', 'builtin', 'built-in'].includes(scope)) return { group: 'other', label: 'System' };
            if (path.includes('/plugins/')) return { group: 'other', label: 'Plugin' };
            if (path.includes('/.system/')) return { group: 'other', label: 'System' };
            if (path.includes('/.codex/skills/')) return { group: 'personal', label: 'Personal' };
            if (path.includes('/.agents/skills/')) return { group: 'project', label: 'Project' };
            return { group: 'other', label: scope ? scope[0].toUpperCase() + scope.slice(1) : 'Other' };
        }

        function compareCodexSkills(left, right) {
            return codexSkillDisplayName(left).localeCompare(codexSkillDisplayName(right), undefined, {
                sensitivity: 'base',
                numeric: true
            }) || String(left.name || '').localeCompare(String(right.name || ''), undefined, { sensitivity: 'base', numeric: true })
                || String(left.path || '').localeCompare(String(right.path || ''), undefined, { sensitivity: 'base', numeric: true });
        }

        function readRecentCodexSkills() {
            try {
                const value = JSON.parse(localStorage.getItem(CODEX_RECENT_SKILLS_KEY) || '[]');
                return Array.isArray(value) ? value.filter(item => item?.name && item?.path).slice(0, 3) : [];
            } catch (_) {
                return [];
            }
        }

        function rememberCodexSkill(skill) {
            const key = codexSkillIdentity(skill);
            const recent = readRecentCodexSkills().filter(item => codexSkillIdentity(item) !== key);
            recent.unshift({ name: skill.name, path: skill.path });
            try { localStorage.setItem(CODEX_RECENT_SKILLS_KEY, JSON.stringify(recent.slice(0, 3))); } catch (_) {}
        }

        function scoreCodexSkillSearch(skill, query) {
            const tokens = String(query || '').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
            if (!tokens.length) return 0;
            const source = codexSkillSource(skill);
            const fields = [
                String(skill.name || '').toLocaleLowerCase(),
                codexSkillDisplayName(skill).toLocaleLowerCase(),
                codexSkillDescription(skill).toLocaleLowerCase(),
                source.label.toLocaleLowerCase(),
                String(skill.scope || '').toLocaleLowerCase(),
                String(skill.path || '').toLocaleLowerCase()
            ];
            let score = 0;
            for (const token of tokens) {
                let tokenScore = Number.POSITIVE_INFINITY;
                fields.forEach((field, fieldIndex) => {
                    const position = field.indexOf(token);
                    if (position < 0) return;
                    const exactBonus = field === token ? -4 : position === 0 ? -2 : 0;
                    tokenScore = Math.min(tokenScore, fieldIndex * 10 + position + exactBonus);
                });
                if (!Number.isFinite(tokenScore)) return null;
                score += tokenScore;
            }
            return score;
        }

        function codexSkillItemHtml(item, index) {
            const selected = selectedCodexSkill?.name === item.name && selectedCodexSkill?.path === item.path;
            const displayName = codexSkillDisplayName(item);
            const description = codexSkillDescription(item);
            const source = codexSkillSource(item);
            const fullName = String(item.name || displayName);
            const directory = codexSkillDirectory(item);
            return `<button type="button" class="codex-skill-item${selected ? ' selected' : ''}" data-codex-skill-path="${escapeHtml(item.path || '')}" title="${escapeHtml(item.path || displayName)}" onclick="selectCodexSkill(${index})"><span class="codex-skill-item-name"><span>${escapeHtml(fullName)}</span><span class="codex-skill-source">${escapeHtml(source.label)}</span></span>${description ? `<span class="codex-skill-description">${escapeHtml(description)}</span>` : ''}<span class="codex-skill-meta"><span class="codex-skill-directory" title="${escapeHtml(directory)}">Dir · ${escapeHtml(directory)}</span></span></button>`;
        }

        function codexSkillSectionHtml(title, entries) {
            if (!entries.length) return '';
            return `<section class="codex-skill-section"><div class="codex-skill-section-title"><span>${escapeHtml(title)}</span><span>${entries.length}</span></div>${entries.map(entry => codexSkillItemHtml(entry.item, entry.index)).join('')}</section>`;
        }

        function codexSkillResultsHtml() {
            const entries = codexSkillItems.map((item, index) => ({ item, index }));
            const query = codexSkillQuery.trim();
            let sections = '';
            if (query) {
                const matches = entries.map(entry => ({ ...entry, score: scoreCodexSkillSearch(entry.item, query) }))
                    .filter(entry => entry.score != null)
                    .sort((left, right) => left.score - right.score || compareCodexSkills(left.item, right.item));
                sections = codexSkillSectionHtml('Search results', matches);
            } else {
                const byIdentity = new Map(entries.map(entry => [codexSkillIdentity(entry.item), entry]));
                const recent = readRecentCodexSkills().map(item => byIdentity.get(codexSkillIdentity(item))).filter(Boolean);
                const recentKeys = new Set(recent.map(entry => codexSkillIdentity(entry.item)));
                const remaining = entries.filter(entry => !recentKeys.has(codexSkillIdentity(entry.item)));
                const group = name => remaining.filter(entry => codexSkillSource(entry.item).group === name)
                    .sort((left, right) => compareCodexSkills(left.item, right.item));
                sections = codexSkillSectionHtml('Recently used', recent)
                    + codexSkillSectionHtml('Current project', group('project'))
                    + codexSkillSectionHtml('Personal', group('personal'))
                    + codexSkillSectionHtml('Other', group('other'));
            }
            const emptyText = query ? 'No skills match your search.' : 'No enabled skills found for this folder.';
            const empty = !sections && !codexSkillLoading && !codexSkillError
                ? `<div class="claude-resume-meta codex-skill-empty">${emptyText}</div>` : '';
            return `${codexSkillError ? `<div class="claude-resume-meta codex-skill-error">${escapeHtml(codexSkillError)}</div>` : ''}${sections}${empty}`;
        }

        function renderCodexSkillPanel(focusSearch = false) {
            const panel = document.getElementById('codex-skill-panel');
            if (!panel) return;
            panel.classList.toggle('active', codexSkillPanelOpen);
            if (!codexSkillPanelOpen) { panel.innerHTML = ''; return; }
            panel.innerHTML = `<div class="codex-skill-header"><div class="codex-skill-header-row"><span>Available skills</span><span>${codexSkillLoading ? 'Loading…' : codexSkillItems.length}</span></div><input id="codex-skill-search" class="codex-skill-search" type="search" aria-label="Search skills" placeholder="Search skills…" value="${escapeHtml(codexSkillQuery)}" oninput="updateCodexSkillQuery(this.value)" autocomplete="off" spellcheck="false"></div><div id="codex-skill-results">${codexSkillResultsHtml()}</div>`;
            if (focusSearch) {
                requestAnimationFrame(() => {
                    const search = document.getElementById('codex-skill-search');
                    if (!search) return;
                    search.focus({ preventScroll: true });
                    search.setSelectionRange(search.value.length, search.value.length);
                });
            }
            updateTerminalControlsHeight();
        }

        function updateCodexSkillQuery(value) {
            codexSkillQuery = String(value || '');
            const results = document.getElementById('codex-skill-results');
            if (results) results.innerHTML = codexSkillResultsHtml();
            else renderCodexSkillPanel(true);
            updateTerminalControlsHeight();
        }

        async function toggleCodexSkillPanel() {
            if (!codexReadyForInput()) return;
            codexSkillPanelOpen = !codexSkillPanelOpen;
            codexModelPanelOpen = false;
            codexResumePanelOpen = false;
            codexForkPanelOpen = false;
            codexPromptPanelOpen = false;
            document.getElementById('codex-model-panel').classList.remove('active');
            document.getElementById('codex-resume-panel').classList.remove('active');
            document.getElementById('codex-fork-panel').classList.remove('active');
            document.getElementById('codex-prompt-panel').classList.remove('active');
            if (!codexSkillPanelOpen) {
                renderCodexSkillPanel();
                updateTerminalControlsHeight();
                return;
            }
            codexSkillLoading = true;
            codexSkillQuery = '';
            codexSkillError = '';
            codexSkillItems = [];
            renderCodexSkillPanel(true);
            try {
                const res = await fetchWithTimeout(`/api/sessions/${activeSessionId}/codex-skills?forceReload=true`, {}, 30000);
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Failed to load skills');
                codexSkillItems = data.skills || [];
                codexSkillLoading = false;
                codexSkillError = (data.errors || []).map(item => item.message || String(item)).filter(Boolean).join(' · ');
                renderCodexSkillPanel(true);
            } catch (error) {
                codexSkillLoading = false;
                codexSkillError = error.message;
                renderCodexSkillPanel(true);
            }
        }

        function selectCodexSkill(index) {
            const skill = codexSkillItems[index];
            if (!skill) return;
            const alreadySelected = selectedCodexSkill?.name === skill.name && selectedCodexSkill?.path === skill.path;
            selectedCodexSkill = alreadySelected ? null : { name: skill.name, path: skill.path };
            if (selectedCodexSkill) rememberCodexSkill(skill);
            codexSkillPanelOpen = false;
            renderCodexSkillPanel();
            applyCodexState({});
            updateTerminalControlsHeight();
        }

        function clearCodexSkillSelection() {
            selectedCodexSkill = null;
            applyCodexState({});
        }
        async function selectCodexResumeThread(threadId) {
            if (codexResumeInFlight || codexForkInFlight || codexState.resuming) return;
            codexResumeInFlight = true;
            const panel = document.getElementById('codex-resume-panel');
            const sessionId = activeSessionId;
            cancelCodexThreadPicker(panel);
            panel.innerHTML = '<div class="claude-resume-meta" style="padding:12px;">Resuming conversation…</div>';
            applyCodexState({ resuming: true, canAbort: true });
            updateTerminalControlsHeight();
            let failure = '';
            try {
                const res = await fetchWithTimeout(`/api/sessions/${sessionId}/codex-resume`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId })
                }, 70000);
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Unable to resume Codex thread');
                if (activeSessionId !== sessionId) return;
                codexResumePanelOpen = false;
                panel.classList.remove('active');
            } catch (error) {
                failure = /resume aborted/i.test(error.message || '')
                    ? 'Conversation recovery stopped.'
                    : (error.message || 'Unable to resume Codex thread');
            } finally {
                codexResumeInFlight = false;
                if (activeSessionId !== sessionId) { applyCodexState({}); return; }
                // 本地 in-flight 也参与控件状态，清除后必须主动重绘。
                applyCodexState({ resuming: false, canAbort: false });
                if (failure) {
                    codexResumePanelOpen = true;
                    panel.classList.add('active');
                    panel.dataset.resumeError = 'true';
                    panel.innerHTML = `<div class="claude-resume-meta" style="padding:12px;color:#ff6b61;">${escapeHtml(failure)}</div>`;
                }
                updateTerminalControlsHeight();
            }
        }
        async function selectCodexForkThread(threadId) {
            if (!codexReadyForInput()) return;
            codexForkInFlight = true;
            const sessionId = activeSessionId;
            const panel = document.getElementById('codex-fork-panel');
            cancelCodexThreadPicker(panel);
            panel.innerHTML = '<div class="claude-resume-meta" style="padding:12px;">Forking and switching this conversation...</div>';
            applyCodexState({});
            updateTerminalControlsHeight();
            try {
                const res = await fetchWithTimeout(`/api/sessions/${sessionId}/codex-fork`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId }) }, 60000);
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Unable to fork Codex thread');
                if (activeSessionId !== sessionId) return;
                codexForkPanelOpen = false;
                panel.classList.remove('active');
                panel.innerHTML = '';
            } catch (error) {
                if (activeSessionId !== sessionId) return;
                panel.innerHTML = `<div class="codex-history-notice" role="alert">${escapeHtml(error.message)} <button type="button" class="small-btn" onclick="loadCodexThreadPanel(document.getElementById('codex-fork-panel'), 'fork')">Back to sessions</button></div>`;
            } finally {
                codexForkInFlight = false;
                if (activeSessionId !== sessionId) { applyCodexState({}); return; }
                applyCodexState({});
                updateTerminalControlsHeight();
            }
        }
