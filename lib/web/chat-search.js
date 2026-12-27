// VS Code-style full-history search modal for single sessions and group chats.
(() => {
    const PAGE_LIMIT = 30;
    const DEBOUNCE_MS = 200;
    const MAX_HIGHLIGHT_MARKS = 500;
    const SKIP_HIGHLIGHT_TAGS = new Set(['SCRIPT', 'STYLE', 'MARK', 'SVG', 'TEXTAREA', 'INPUT', 'BUTTON', 'SELECT', 'OPTION']);

    const state = {
        open: false,
        mode: null,
        targetId: '',
        targetName: '',
        query: '',
        role: 'all',
        caseSensitive: false,
        memberId: '',
        members: [],
        items: [],
        totalTurns: 0,
        totalMatches: 0,
        hasMore: false,
        loading: false,
        loadingMore: false,
        error: '',
        expandedIds: new Set(),
        detailCache: new Map(),
        detailLoading: new Set(),
        detailErrors: new Map(),
        debounceTimer: null,
        searchController: null,
        searchSeq: 0,
        detailControllers: new Map(),
        lastTrigger: null
    };

    function el(id) {
        return document.getElementById(id);
    }

    function safeEscape(value) {
        if (typeof escapeHtml === 'function') return escapeHtml(value);
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function requestJson(url, signal) {
        const doFetch = typeof fetchWithTimeout === 'function'
            ? fetchWithTimeout(url, { signal }, 15000)
            : fetch(url, { signal });
        return doFetch.then(async response => {
            const data = await response.json().catch(() => null);
            if (!response.ok || (data && data.success === false)) {
                throw new Error(data?.error || `Request failed (${response.status})`);
            }
            return data || {};
        });
    }

    async function copyRawText(text) {
        if (typeof copyTextToClipboard === 'function') {
            await copyTextToClipboard(text);
            return;
        }
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return;
        }
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }

    function formatSearchTime(value) {
        if (!value) return '';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        const now = new Date();
        const sameYear = date.getFullYear() === now.getFullYear();
        const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
        const pad = n => String(n).padStart(2, '0');
        const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
        if (sameDay) return hm;
        const md = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
        return sameYear ? `${md} ${hm}` : `${date.getFullYear()}/${md} ${hm}`;
    }

    function formatMatchStats(totalMatches, totalTurns) {
        const m = Number(totalMatches) || 0;
        const t = Number(totalTurns) || 0;
        return `${m} ${m === 1 ? 'match' : 'matches'} in ${t} ${t === 1 ? 'turn' : 'turns'}`;
    }

    function highlightEscapedText(text, query, caseSensitive) {
        const source = String(text ?? '');
        const needle = String(query ?? '');
        if (!needle) return safeEscape(source);
        const haystack = caseSensitive ? source : source.toLowerCase();
        const target = caseSensitive ? needle : needle.toLowerCase();
        if (!target) return safeEscape(source);

        let out = '';
        let pos = 0;
        let marks = 0;
        while (pos < source.length && marks < MAX_HIGHLIGHT_MARKS) {
            const idx = haystack.indexOf(target, pos);
            if (idx < 0) break;
            if (idx > pos) out += safeEscape(source.slice(pos, idx));
            out += `<mark class="chat-search-mark">${safeEscape(source.slice(idx, idx + needle.length))}</mark>`;
            pos = idx + needle.length;
            marks++;
        }
        if (pos < source.length) out += safeEscape(source.slice(pos));
        return out;
    }

    function highlightDomMatches(root, query, caseSensitive) {
        const needle = String(query ?? '');
        if (!root || !needle) return;
        const target = caseSensitive ? needle : needle.toLowerCase();
        if (!target) return;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
                let parent = node.parentElement;
                while (parent && parent !== root) {
                    if (SKIP_HIGHLIGHT_TAGS.has(parent.tagName) || parent.classList.contains('md-code-header')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    parent = parent.parentElement;
                }
                const value = caseSensitive ? node.nodeValue : node.nodeValue.toLowerCase();
                return value.includes(target) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            }
        });

        const nodes = [];
        let current;
        while ((current = walker.nextNode())) nodes.push(current);

        let totalMarks = 0;
        for (const textNode of nodes) {
            if (totalMarks >= MAX_HIGHLIGHT_MARKS) break;
            const raw = textNode.nodeValue || '';
            const cmp = caseSensitive ? raw : raw.toLowerCase();
            let pos = 0;
            const frag = document.createDocumentFragment();
            let matched = false;
            while (pos < raw.length && totalMarks < MAX_HIGHLIGHT_MARKS) {
                const idx = cmp.indexOf(target, pos);
                if (idx < 0) break;
                matched = true;
                if (idx > pos) frag.appendChild(document.createTextNode(raw.slice(pos, idx)));
                const mark = document.createElement('mark');
                mark.className = 'chat-search-mark';
                mark.textContent = raw.slice(idx, idx + needle.length);
                frag.appendChild(mark);
                pos = idx + needle.length;
                totalMarks++;
            }
            if (!matched) continue;
            if (pos < raw.length) frag.appendChild(document.createTextNode(raw.slice(pos)));
            textNode.parentNode?.replaceChild(frag, textNode);
        }
    }

    function abortPendingRequests() {
        if (state.debounceTimer) {
            clearTimeout(state.debounceTimer);
            state.debounceTimer = null;
        }
        if (state.searchController) {
            state.searchController.abort();
            state.searchController = null;
        }
        for (const controller of state.detailControllers.values()) {
            controller.abort();
        }
        state.detailControllers.clear();
        state.detailLoading.clear();
    }

    function resetSearchResults() {
        state.items = [];
        state.totalTurns = 0;
        state.totalMatches = 0;
        state.hasMore = false;
        state.loading = false;
        state.loadingMore = false;
        state.error = '';
        state.expandedIds.clear();
        state.detailLoading.clear();
        state.detailErrors.clear();
    }

    function syncControlsUI() {
        const titleEl = el('chat-search-title');
        const subtitleEl = el('chat-search-subtitle');
        const inputEl = el('chat-search-input');
        const clearBtn = el('chat-search-clear-btn');
        const caseBtn = el('chat-search-case-btn');
        const memberSelect = el('chat-search-member');

        if (titleEl) {
            titleEl.textContent = state.mode === 'room' ? 'Search group' : 'Search conversation';
        }
        if (subtitleEl) {
            const label = state.targetName || (state.mode === 'room' ? 'Group' : 'Session');
            subtitleEl.textContent = `${label} · Prompts & Replies`;
        }
        if (inputEl) {
            inputEl.placeholder = state.mode === 'room'
                ? 'Search full group history…'
                : 'Search full conversation history…';
            if (inputEl.value !== state.query) inputEl.value = state.query;
        }
        if (clearBtn) {
            clearBtn.hidden = !state.query;
        }
        if (caseBtn) {
            caseBtn.setAttribute('aria-pressed', String(state.caseSensitive));
            caseBtn.classList.toggle('active', state.caseSensitive);
        }
        document.querySelectorAll('.chat-search-role-btn').forEach(btn => {
            const active = btn.dataset.searchRole === state.role;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        if (memberSelect) {
            const isRoom = state.mode === 'room';
            memberSelect.hidden = !isRoom;
            if (isRoom) renderMemberOptions(memberSelect);
        }
        syncStatsUI();
    }

    function renderMemberOptions(selectEl) {
        const current = state.memberId || '';
        const options = ['<option value="">All members</option>'];
        for (const member of state.members) {
            const id = String(member.id || '');
            if (!id) continue;
            const name = String(member.name || 'Member');
            const suffix = member.left ? ' (left)' : '';
            const selected = id === current ? ' selected' : '';
            options.push(`<option value="${safeEscape(id)}"${selected}>${safeEscape(name + suffix)}</option>`);
        }
        selectEl.innerHTML = options.join('');
        selectEl.value = current;
    }

    function syncStatsUI() {
        const statsEl = el('chat-search-stats');
        if (!statsEl) return;
        const trimmed = state.query.trim();
        if (!trimmed) {
            statsEl.textContent = 'Type to search prompts and replies';
            statsEl.className = 'chat-search-stats';
            return;
        }
        if (state.loading) {
            statsEl.textContent = 'Searching…';
            statsEl.className = 'chat-search-stats loading';
            return;
        }
        if (state.error) {
            statsEl.textContent = state.error;
            statsEl.className = 'chat-search-stats error';
            return;
        }
        if (!state.items.length) {
            statsEl.textContent = 'No matching conversations';
            statsEl.className = 'chat-search-stats empty';
            return;
        }
        statsEl.textContent = formatMatchStats(state.totalMatches, state.totalTurns);
        statsEl.className = 'chat-search-stats';
    }

    function renderAuthorDot(color) {
        if (!color) return '';
        return `<span class="chat-search-color-dot" style="background:${safeEscape(color)}" aria-hidden="true"></span>`;
    }

    function renderCardHeaderMeta(item) {
        if (state.mode === 'room') {
            const author = safeEscape(item.authorName || 'User');
            const authorDot = renderAuthorDot(item.authorColor);
            const replies = Array.isArray(item.replyAuthors) ? item.replyAuthors : [];
            const chips = replies.slice(0, 4).map(ra => {
                const matchedClass = ra.matched ? ' matched' : '';
                return `<span class="chat-search-author-chip${matchedClass}">${renderAuthorDot(ra.avatarColor)}<span>${safeEscape(ra.name || 'Member')}</span></span>`;
            }).join('');
            const extra = replies.length > 4 ? `<span class="chat-search-author-chip">+${replies.length - 4}</span>` : '';
            return `<span class="chat-search-author-main">${authorDot}<span>${author}</span></span>${chips ? `<span class="chat-search-reply-chips">${chips}${extra}</span>` : ''}`;
        }

        const roles = Array.isArray(item.matchedRoles) ? item.matchedRoles : [];
        const hasUser = roles.includes('user');
        const hasAssistant = roles.includes('assistant');
        let label = '';
        if (hasUser && hasAssistant) label = 'Question & Reply';
        else if (hasUser) label = 'Question';
        else if (hasAssistant) label = 'Reply';
        else label = item.snippets?.[0]?.authorName || 'Turn';

        const dotClass = hasUser && !hasAssistant ? 'user' : (!hasUser && hasAssistant ? 'assistant' : 'both');
        return `<span class="chat-search-author-main"><span class="chat-search-role-dot ${dotClass}" aria-hidden="true"></span><span>${safeEscape(label)}</span></span>`;
    }

    function renderCardSnippets(item) {
        const snippets = Array.isArray(item.snippets) && item.snippets.length
            ? item.snippets.slice(0, 2)
            : (item.promptPreview ? [{ role: 'user', authorName: item.authorName || 'You', text: item.promptPreview }] : []);
        if (!snippets.length) return '';

        return snippets.map(snippet => {
            const isUser = snippet.role === 'user';
            const tagClass = isUser ? 'user' : 'assistant';
            const tagLabel = state.mode === 'room' && !isUser
                ? (snippet.authorName || 'Reply')
                : (isUser ? 'Q' : 'A');
            const dot = state.mode === 'room' && !isUser ? renderAuthorDot(snippet.authorColor) : '';
            const highlighted = highlightEscapedText(snippet.text || '', state.query.trim(), state.caseSensitive);
            return `<div class="chat-search-snippet-line"><span class="chat-search-role-tag ${tagClass}">${dot}${safeEscape(tagLabel)}</span><span class="chat-search-snippet-text">${highlighted}</span></div>`;
        }).join('');
    }

    function buildCardHtml(item) {
        const id = String(item.id || '');
        const expanded = state.expandedIds.has(id);
        const turnBadge = Number(item.turnNumber) > 0
            ? `<span class="chat-search-turn-badge">#${Number(item.turnNumber)}</span>`
            : '';
        const timeStr = formatSearchTime(item.createdAt);
        const matchCount = Number(item.matchCount) || 0;
        const matchTitle = `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`;

        return `
            <article class="chat-search-card${expanded ? ' expanded' : ''}" data-turn-id="${safeEscape(id)}">
                <button type="button" class="chat-search-card-header" data-search-toggle="${safeEscape(id)}" aria-expanded="${expanded ? 'true' : 'false'}">
                    <span class="chat-search-chevron" aria-hidden="true">›</span>
                    ${turnBadge}
                    <span class="chat-search-card-meta">${renderCardHeaderMeta(item)}</span>
                    ${timeStr ? `<span class="chat-search-time">${safeEscape(timeStr)}</span>` : ''}
                    <span class="chat-search-match-pill" title="${safeEscape(matchTitle)}">${matchCount}</span>
                </button>
                <div class="chat-search-card-preview" data-search-preview-toggle="${safeEscape(id)}">${renderCardSnippets(item)}</div>
                <div class="chat-search-card-detail" ${expanded ? '' : 'hidden'}></div>
            </article>
        `;
    }

    function renderMarkdownHtml(text, sessionId) {
        if (typeof renderMarkdown === 'function') {
            return renderMarkdown(text || '', { sessionId: sessionId || (state.mode === 'session' ? state.targetId : '') });
        }
        return `<div class="chat-search-plain-text">${safeEscape(text || '')}</div>`;
    }

    function populateCardDetail(cardEl, turnId) {
        const detailContainer = cardEl?.querySelector('.chat-search-card-detail');
        if (!detailContainer) return;

        if (!state.expandedIds.has(turnId)) {
            detailContainer.hidden = true;
            return;
        }
        detailContainer.hidden = false;

        if (state.detailLoading.has(turnId)) {
            detailContainer.innerHTML = '<div class="chat-search-detail-state">Loading full turn…</div>';
            return;
        }
        const err = state.detailErrors.get(turnId);
        if (err) {
            detailContainer.innerHTML = `<div class="chat-search-detail-state error"><span>${safeEscape(err)}</span><button type="button" class="small-btn" data-search-retry-detail="${safeEscape(turnId)}">Retry</button></div>`;
            return;
        }

        const detail = state.detailCache.get(turnId);
        if (!detail) {
            detailContainer.innerHTML = '<div class="chat-search-detail-state">Loading full turn…</div>';
            return;
        }

        const sections = [];
        if (detail.prompt) {
            const p = detail.prompt;
            const time = formatSearchTime(p.createdAt || detail.createdAt);
            const author = p.authorName || 'You';
            sections.push(`
                <section class="chat-search-detail-section prompt">
                    <header class="chat-search-detail-head">
                        <span class="chat-search-detail-badge user">Question</span>
                        <span class="chat-search-detail-author">${renderAuthorDot(p.authorColor)}<span>${safeEscape(author)}</span></span>
                        ${time ? `<span class="chat-search-detail-time">${safeEscape(time)}</span>` : ''}
                        <button type="button" class="chat-search-copy-btn" data-search-copy-turn="${safeEscape(turnId)}" data-search-copy-kind="prompt" aria-label="Copy question">Copy</button>
                    </header>
                    <div class="chat-search-detail-body">${renderMarkdownHtml(p.text || '', state.mode === 'session' ? state.targetId : '')}</div>
                </section>
            `);
        }

        const replies = Array.isArray(detail.replies) ? detail.replies : [];
        replies.forEach((reply, idx) => {
            const time = formatSearchTime(reply.createdAt || detail.createdAt);
            const author = reply.authorName || (state.mode === 'room' ? 'Member' : 'Assistant');
            sections.push(`
                <section class="chat-search-detail-section reply">
                    <header class="chat-search-detail-head">
                        <span class="chat-search-detail-badge assistant">Reply</span>
                        <span class="chat-search-detail-author">${renderAuthorDot(reply.authorColor)}<span>${safeEscape(author)}</span></span>
                        ${time ? `<span class="chat-search-detail-time">${safeEscape(time)}</span>` : ''}
                        <button type="button" class="chat-search-copy-btn" data-search-copy-turn="${safeEscape(turnId)}" data-search-copy-kind="reply" data-search-copy-index="${idx}" aria-label="Copy reply">Copy</button>
                    </header>
                    <div class="chat-search-detail-body">${renderMarkdownHtml(reply.text || '', reply.sessionId || (state.mode === 'session' ? state.targetId : ''))}</div>
                </section>
            `);
        });

        if (!sections.length) {
            detailContainer.innerHTML = '<div class="chat-search-detail-state">No message text available for this turn.</div>';
            return;
        }

        detailContainer.innerHTML = sections.join('');
        const query = state.query.trim();
        if (query) {
            detailContainer.querySelectorAll('.chat-search-detail-body').forEach(body => {
                highlightDomMatches(body, query, state.caseSensitive);
            });
        }
    }

    function updateSingleCard(turnId) {
        const listEl = el('chat-search-results');
        if (!listEl) return;
        const cardEl = Array.from(listEl.querySelectorAll('.chat-search-card')).find(node => node.dataset.turnId === turnId);
        if (!cardEl) return;
        const expanded = state.expandedIds.has(turnId);
        cardEl.classList.toggle('expanded', expanded);
        const headerBtn = cardEl.querySelector('.chat-search-card-header');
        if (headerBtn) headerBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        populateCardDetail(cardEl, turnId);
    }

    function renderResultsList() {
        const listEl = el('chat-search-results');
        if (!listEl) return;
        const trimmed = state.query.trim();

        if (!trimmed) {
            listEl.innerHTML = '<div class="chat-search-empty-state"><p>Search across every turn in full history, including older archived pages.</p><p class="chat-search-empty-sub">Click any matched turn to expand the complete prompt and reply.</p></div>';
            return;
        }
        if (state.loading) {
            listEl.innerHTML = '<div class="chat-search-empty-state">Searching…</div>';
            return;
        }
        if (state.error) {
            listEl.innerHTML = `<div class="chat-search-empty-state error"><p>${safeEscape(state.error)}</p><button type="button" class="small-btn" data-search-retry-list>Retry</button></div>`;
            return;
        }
        if (!state.items.length) {
            listEl.innerHTML = '<div class="chat-search-empty-state"><p>No matching conversations</p><p class="chat-search-empty-sub">Try a different keyword or adjust the role/case filters.</p></div>';
            return;
        }

        const cardsHtml = state.items.map(buildCardHtml).join('');
        const moreHtml = state.hasMore
            ? `<div class="chat-search-more-wrap"><button type="button" class="chat-search-more-btn" data-search-load-more ${state.loadingMore ? 'disabled' : ''}>${state.loadingMore ? 'Loading more…' : 'Load more results'}</button></div>`
            : '';
        listEl.innerHTML = cardsHtml + moreHtml;

        if (state.expandedIds.size) {
            listEl.querySelectorAll('.chat-search-card').forEach(cardEl => {
                const id = cardEl.dataset.turnId;
                if (id && state.expandedIds.has(id)) populateCardDetail(cardEl, id);
            });
        }
    }

    function appendResultCards(newItems) {
        const listEl = el('chat-search-results');
        if (!listEl) return;
        listEl.querySelector('.chat-search-more-wrap')?.remove();
        if (newItems.length) {
            const temp = document.createElement('div');
            temp.innerHTML = newItems.map(buildCardHtml).join('');
            while (temp.firstChild) listEl.appendChild(temp.firstChild);
        }
        if (state.hasMore) {
            const wrap = document.createElement('div');
            wrap.className = 'chat-search-more-wrap';
            wrap.innerHTML = `<button type="button" class="chat-search-more-btn" data-search-load-more ${state.loadingMore ? 'disabled' : ''}>${state.loadingMore ? 'Loading more…' : 'Load more results'}</button>`;
            listEl.appendChild(wrap);
        }
    }

    function buildSearchUrl(offset) {
        const params = new URLSearchParams();
        params.set('q', state.query.trim());
        params.set('role', state.role);
        params.set('caseSensitive', state.caseSensitive ? '1' : '0');
        params.set('limit', String(PAGE_LIMIT));
        params.set('offset', String(offset));
        if (state.mode === 'room') {
            if (state.memberId) params.set('memberId', state.memberId);
            return `/api/rooms/${encodeURIComponent(state.targetId)}/search?${params.toString()}`;
        }
        return `/api/sessions/${encodeURIComponent(state.targetId)}/search?${params.toString()}`;
    }

    async function executeSearch({ append = false } = {}) {
        if (!state.open || !state.targetId) return;
        const trimmed = state.query.trim();
        if (!trimmed) {
            if (state.searchController) {
                state.searchController.abort();
                state.searchController = null;
            }
            resetSearchResults();
            syncStatsUI();
            renderResultsList();
            return;
        }

        if (state.searchController) {
            state.searchController.abort();
        }
        const controller = new AbortController();
        state.searchController = controller;
        const seq = ++state.searchSeq;
        const offset = append ? state.items.length : 0;

        if (append) {
            state.loadingMore = true;
            const moreBtn = el('chat-search-results')?.querySelector('[data-search-load-more]');
            if (moreBtn) {
                moreBtn.disabled = true;
                moreBtn.textContent = 'Loading more…';
            }
        } else {
            state.loading = true;
            state.loadingMore = false;
            state.error = '';
            state.expandedIds.clear();
            syncStatsUI();
            renderResultsList();
        }

        try {
            const data = await requestJson(buildSearchUrl(offset), controller.signal);
            if (seq !== state.searchSeq || !state.open) return;

            if (state.mode === 'room' && Array.isArray(data.members)) {
                state.members = data.members;
                const memberSelect = el('chat-search-member');
                if (memberSelect) renderMemberOptions(memberSelect);
            }

            const fetched = Array.isArray(data.items) ? data.items : [];
            state.totalTurns = Number(data.totalTurns) || 0;
            state.totalMatches = Number(data.totalMatches) || 0;
            state.hasMore = Boolean(data.hasMore);
            state.loading = false;
            state.loadingMore = false;
            state.error = '';

            if (append) {
                const existing = new Set(state.items.map(item => String(item.id)));
                const deduped = fetched.filter(item => !existing.has(String(item.id)));
                state.items = state.items.concat(deduped);
                syncStatsUI();
                appendResultCards(deduped);
            } else {
                state.items = fetched;
                syncStatsUI();
                renderResultsList();
            }
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            if (seq !== state.searchSeq || !state.open) return;
            state.loading = false;
            state.loadingMore = false;
            if (append) {
                const moreBtn = el('chat-search-results')?.querySelector('[data-search-load-more]');
                if (moreBtn) {
                    moreBtn.disabled = false;
                    moreBtn.textContent = 'Load more results';
                }
                if (typeof showAppToast === 'function') {
                    showAppToast(err?.message || 'Could not load more results', 'error');
                }
            } else {
                state.error = err?.message || 'Search failed';
                syncStatsUI();
                renderResultsList();
            }
        } finally {
            if (state.searchController === controller) {
                state.searchController = null;
            }
        }
    }

    function scheduleSearch() {
        if (state.debounceTimer) {
            clearTimeout(state.debounceTimer);
            state.debounceTimer = null;
        }
        if (!state.query.trim()) {
            void executeSearch({ append: false });
            return;
        }
        state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;
            void executeSearch({ append: false });
        }, DEBOUNCE_MS);
    }

    async function loadTurnDetail(turnId) {
        if (!turnId || !state.targetId || !state.open) return;
        if (state.detailCache.has(turnId)) {
            updateSingleCard(turnId);
            return;
        }
        if (state.detailLoading.has(turnId)) return;

        const controller = new AbortController();
        state.detailControllers.set(turnId, controller);
        state.detailLoading.add(turnId);
        state.detailErrors.delete(turnId);
        updateSingleCard(turnId);

        const url = state.mode === 'room'
            ? `/api/rooms/${encodeURIComponent(state.targetId)}/search-detail?entryId=${encodeURIComponent(turnId)}`
            : `/api/sessions/${encodeURIComponent(state.targetId)}/search-turn?turnKey=${encodeURIComponent(turnId)}`;

        try {
            const detail = await requestJson(url, controller.signal);
            if (!state.open || !state.targetId) return;
            state.detailCache.set(turnId, detail);
        } catch (err) {
            if (err && err.name === 'AbortError') return;
            state.detailErrors.set(turnId, err?.message || 'Could not load full turn');
        } finally {
            state.detailLoading.delete(turnId);
            if (state.detailControllers.get(turnId) === controller) {
                state.detailControllers.delete(turnId);
            }
            if (state.open) updateSingleCard(turnId);
        }
    }

    function toggleCardExpansion(turnId) {
        if (!turnId) return;
        if (state.expandedIds.has(turnId)) {
            state.expandedIds.delete(turnId);
            updateSingleCard(turnId);
            return;
        }
        state.expandedIds.add(turnId);
        updateSingleCard(turnId);
        if (!state.detailCache.has(turnId)) {
            void loadTurnDetail(turnId);
        }
    }

    function openChatSearch({ mode, targetId, targetName, members = [], trigger = null }) {
        if (!targetId) return;
        const overlay = el('chat-search-overlay');
        if (!overlay) return;

        abortPendingRequests();
        const targetChanged = state.mode !== mode || state.targetId !== targetId;
        state.open = true;
        state.mode = mode;
        state.targetId = String(targetId);
        state.targetName = String(targetName || '');
        state.lastTrigger = trigger || document.activeElement;
        state.detailCache.clear();

        if (targetChanged) {
            state.query = '';
            state.role = 'all';
            state.caseSensitive = false;
            state.memberId = '';
        }
        state.members = mode === 'room'
            ? (Array.isArray(members) ? members.map(m => ({
                id: String(m.id || ''),
                name: String(m.name || m.displayName || 'Member'),
                avatarColor: m.avatarColor || '',
                left: Boolean(m.left || m.leftAt)
            })) : [])
            : [];

        resetSearchResults();
        syncControlsUI();
        renderResultsList();

        overlay.classList.add('active');
        requestAnimationFrame(() => {
            const inputEl = el('chat-search-input');
            if (inputEl) {
                inputEl.focus();
                if (state.query) inputEl.select();
            }
        });
        if (state.query.trim()) {
            void executeSearch({ append: false });
        }
    }

    function openSessionSearch() {
        const sessionId = typeof activeSessionId !== 'undefined' && activeSessionId
            ? activeSessionId
            : window.activeSessionId;
        if (!sessionId) return;
        const titleText = (el('session-title')?.textContent || '').trim() || 'Session';
        openChatSearch({
            mode: 'session',
            targetId: sessionId,
            targetName: titleText,
            trigger: el('session-search-btn')
        });
    }

    function openRoomSearch() {
        const roomId = typeof activeRoomId !== 'undefined' && activeRoomId
            ? activeRoomId
            : (typeof activeRoom !== 'undefined' ? activeRoom?.id : '');
        if (!roomId) return;
        const room = typeof activeRoom !== 'undefined' ? activeRoom : null;
        openChatSearch({
            mode: 'room',
            targetId: roomId,
            targetName: room?.name || 'Group',
            members: room?.members || [],
            trigger: el('room-search-btn')
        });
    }

    function closeChatSearch(event) {
        if (event && event.target !== event.currentTarget) return;
        const overlay = el('chat-search-overlay');
        if (overlay) overlay.classList.remove('active');
        abortPendingRequests();
        state.open = false;
        state.detailCache.clear();
        const trigger = state.lastTrigger;
        state.lastTrigger = null;
        if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
            try { trigger.focus(); } catch (_) {}
        }
    }

    function handleCopyClick(btn) {
        const turnId = btn.dataset.searchCopyTurn;
        const kind = btn.dataset.searchCopyKind;
        const detail = state.detailCache.get(turnId);
        if (!detail) return;
        let text = '';
        if (kind === 'prompt') {
            text = detail.prompt?.text || '';
        } else if (kind === 'reply') {
            const idx = Number(btn.dataset.searchCopyIndex);
            text = detail.replies?.[idx]?.text || '';
        }
        if (!text) return;
        void copyRawText(text).then(() => {
            btn.textContent = 'Copied';
            btn.classList.add('copied');
            clearTimeout(btn._copyTimer);
            btn._copyTimer = setTimeout(() => {
                btn.textContent = 'Copy';
                btn.classList.remove('copied');
            }, 1400);
        }).catch(() => {
            if (typeof showAppToast === 'function') showAppToast('Copy failed', 'error');
        });
    }

    function bindEvents() {
        const overlay = el('chat-search-overlay');
        const inputEl = el('chat-search-input');
        const clearBtn = el('chat-search-clear-btn');
        const caseBtn = el('chat-search-case-btn');
        const memberSelect = el('chat-search-member');
        const resultsEl = el('chat-search-results');

        if (overlay) {
            overlay.addEventListener('keydown', event => {
                if (event.key === 'Escape' && state.open) {
                    event.preventDefault();
                    event.stopPropagation();
                    closeChatSearch();
                }
            });
        }

        if (inputEl) {
            inputEl.addEventListener('input', () => {
                state.query = inputEl.value;
                if (clearBtn) clearBtn.hidden = !state.query;
                scheduleSearch();
            });
            inputEl.addEventListener('keydown', event => {
                if (event.key === 'Enter' && !event.isComposing) {
                    event.preventDefault();
                    if (state.debounceTimer) {
                        clearTimeout(state.debounceTimer);
                        state.debounceTimer = null;
                    }
                    void executeSearch({ append: false });
                }
            });
        }

        if (clearBtn) {
            clearBtn.addEventListener('click', () => {
                state.query = '';
                if (inputEl) {
                    inputEl.value = '';
                    inputEl.focus();
                }
                clearBtn.hidden = true;
                void executeSearch({ append: false });
            });
        }

        if (caseBtn) {
            caseBtn.addEventListener('click', () => {
                state.caseSensitive = !state.caseSensitive;
                caseBtn.setAttribute('aria-pressed', String(state.caseSensitive));
                caseBtn.classList.toggle('active', state.caseSensitive);
                if (state.query.trim()) void executeSearch({ append: false });
            });
        }

        document.querySelectorAll('.chat-search-role-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const nextRole = btn.dataset.searchRole || 'all';
                if (state.role === nextRole) return;
                state.role = nextRole;
                document.querySelectorAll('.chat-search-role-btn').forEach(other => {
                    const active = other.dataset.searchRole === state.role;
                    other.classList.toggle('active', active);
                    other.setAttribute('aria-pressed', String(active));
                });
                if (state.query.trim()) void executeSearch({ append: false });
            });
        });

        if (memberSelect) {
            memberSelect.addEventListener('change', () => {
                state.memberId = memberSelect.value || '';
                if (state.query.trim()) void executeSearch({ append: false });
            });
        }

        if (resultsEl) {
            resultsEl.addEventListener('click', event => {
                const copyBtn = event.target.closest?.('[data-search-copy-turn]');
                if (copyBtn) {
                    event.preventDefault();
                    event.stopPropagation();
                    handleCopyClick(copyBtn);
                    return;
                }
                const retryDetail = event.target.closest?.('[data-search-retry-detail]');
                if (retryDetail) {
                    event.preventDefault();
                    void loadTurnDetail(retryDetail.dataset.searchRetryDetail);
                    return;
                }
                const retryList = event.target.closest?.('[data-search-retry-list]');
                if (retryList) {
                    event.preventDefault();
                    void executeSearch({ append: false });
                    return;
                }
                const loadMore = event.target.closest?.('[data-search-load-more]');
                if (loadMore) {
                    event.preventDefault();
                    if (!state.loadingMore && state.hasMore) {
                        void executeSearch({ append: true });
                    }
                    return;
                }
                const headerBtn = event.target.closest?.('[data-search-toggle]');
                if (headerBtn) {
                    event.preventDefault();
                    toggleCardExpansion(headerBtn.dataset.searchToggle);
                    return;
                }
                const previewEl = event.target.closest?.('[data-search-preview-toggle]');
                if (previewEl) {
                    const sel = window.getSelection?.()?.toString();
                    if (!sel) {
                        toggleCardExpansion(previewEl.dataset.searchPreviewToggle);
                    }
                }
            });
        }
    }

    window.openSessionSearch = openSessionSearch;
    window.openRoomSearch = openRoomSearch;
    window.closeChatSearch = closeChatSearch;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }
})();
