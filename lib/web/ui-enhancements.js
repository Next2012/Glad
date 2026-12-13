// Shared UI enhancements: syntax highlighting, code/message copy, scroll-to-bottom pill,
// global Escape modal dismissal, and reusable themed confirm/prompt dialogs.
(() => {
    // 1. Lightweight syntax highlighting for markdown code blocks via bundled highlight.js
    const assetBase = new URL('.', document.currentScript?.src || window.location.href);
    let hljsPromise = null;
    let styleSyncing = false;

    async function syncHighlightTheme() {
        if (!window.gladAssets || styleSyncing) return;
        styleSyncing = true;
        try {
            const theme = document.documentElement.dataset.theme === 'dark' ? 'github-dark' : 'github';
            await window.gladAssets.loadStyle(`vendor/highlight/styles/${theme}.min.css`);
            const expected = new URL(`vendor/highlight/styles/${theme}.min.css`, assetBase).href;
            for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
                if (/\/vendor\/highlight\/styles\/github(?:-dark)?\.min\.css$/.test(link.href)) {
                    link.disabled = link.href !== expected;
                }
            }
        } catch (_) {
            // Plain monospace code remains legible if highlight stylesheet fails to load.
        } finally {
            styleSyncing = false;
        }
    }

    function ensureHighlightJs() {
        if (window.hljs) return Promise.resolve(window.hljs);
        if (!window.gladAssets) return Promise.resolve(null);
        if (!hljsPromise) {
            hljsPromise = Promise.all([
                window.gladAssets.loadScript('vendor/highlight/highlight.min.js'),
                syncHighlightTheme()
            ]).then(() => window.hljs || null).catch(() => {
                hljsPromise = null;
                return null;
            });
        }
        return hljsPromise;
    }

    function highlightCodeElement(code) {
        if (!window.hljs || !code || !code.isConnected) return;
        const match = code.className.match(/(?:^|\s)language-([^\s]+)/);
        if (!match) return;
        const rawLang = match[1].toLowerCase();
        const lang = window.hljs.getLanguage(rawLang) ? rawLang : null;
        if (!lang) return;
        const text = code.textContent || '';
        if (!text || text.length > 65536) return;
        if (code.dataset.hljsSrc === text && code.classList.contains('hljs')) return;
        try {
            const result = window.hljs.highlight(text, { language: lang, ignoreIllegals: true });
            code.innerHTML = result.value;
            code.classList.add('hljs');
            code.dataset.hljsSrc = text;
        } catch (_) {
            // Keep escaped plain code on highlighter error.
        }
    }

    function highlightContainer(container = document) {
        if (!container?.querySelectorAll) return;
        const candidates = Array.from(container.querySelectorAll('pre.md-code-block > code[class*="language-"]'))
            .filter(code => code.dataset.hljsSrc !== (code.textContent || ''));
        if (!candidates.length) return;
        if (window.hljs) {
            for (const code of candidates) highlightCodeElement(code);
            return;
        }
        void ensureHighlightJs().then(hljs => {
            if (!hljs) return;
            for (const code of candidates) highlightCodeElement(code);
        });
    }

    window.addEventListener('glad-theme-change', () => {
        if (window.hljs) void syncHighlightTheme();
    });

    window.gladMarkdownHighlight = Object.freeze({ highlightContainer, syncHighlightTheme });

    // 2. Delegated Copy buttons for Markdown code blocks and Chat message bubbles
    function extractMessageCopyText(button) {
        const roomBubble = button.closest('.room-entry-bubble');
        if (roomBubble) {
            const textEl = roomBubble.querySelector('.room-entry-text');
            return textEl ? textEl.innerText.trim() : '';
        }
        const messageBubble = button.closest('.codex-message, .claude-message');
        if (!messageBubble) return '';
        const md = messageBubble.querySelector('.markdown-document');
        if (md) return md.innerText.trim();
        const clone = messageBubble.cloneNode(true);
        clone.querySelectorAll('.msg-copy-btn, .claude-message-attachments, .md-code-header').forEach(el => el.remove());
        return (clone.innerText || clone.textContent || '').trim();
    }

    async function writeClipboardText(text) {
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

    document.addEventListener('click', event => {
        const codeCopy = event.target.closest?.('[data-copy-code]');
        if (codeCopy) {
            event.preventDefault();
            event.stopPropagation();
            const pre = codeCopy.closest('pre');
            const code = pre?.querySelector('code');
            const text = code?.textContent || '';
            if (!text) return;
            void writeClipboardText(text).then(() => {
                codeCopy.textContent = 'Copied';
                codeCopy.classList.add('copied');
                clearTimeout(codeCopy._copyTimer);
                codeCopy._copyTimer = setTimeout(() => {
                    codeCopy.textContent = 'Copy';
                    codeCopy.classList.remove('copied');
                }, 1400);
            }).catch(() => {
                if (typeof showAppToast === 'function') showAppToast('Copy failed', 'error');
            });
            return;
        }

        const msgCopy = event.target.closest?.('[data-copy-message]');
        if (msgCopy) {
            event.preventDefault();
            event.stopPropagation();
            const text = extractMessageCopyText(msgCopy);
            if (!text) return;
            void writeClipboardText(text).then(() => {
                msgCopy.classList.add('copied');
                msgCopy.setAttribute('aria-label', 'Copied');
                clearTimeout(msgCopy._copyTimer);
                msgCopy._copyTimer = setTimeout(() => {
                    msgCopy.classList.remove('copied');
                    msgCopy.setAttribute('aria-label', 'Copy message');
                }, 1400);
                if (typeof showAppToast === 'function') showAppToast('Message copied', 'success');
            }).catch(() => {
                if (typeof showAppToast === 'function') showAppToast('Copy failed', 'error');
            });
        }
    });

    // 3. Floating "↓ Back to bottom" scroll-to-bottom pill for chat scrollers
    const SCROLL_THRESHOLD = 120;
    const scrollerConfigs = [
        { scrollerId: 'claude-chat-container', parentId: 'terminal-view' },
        { scrollerId: 'codex-chat-container', parentId: 'terminal-view' },
        { scrollerId: 'antigravity-chat-container', parentId: 'terminal-view' },
        { scrollerId: 'room-message-list', parentId: 'room-view' }
    ];

    function initScrollToBottomButtons() {
        const controllers = new Map();

        function ensureButton(parent) {
            let btn = parent.querySelector(':scope > .chat-scroll-bottom-btn');
            if (!btn) {
                btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'chat-scroll-bottom-btn';
                btn.setAttribute('aria-label', 'Back to bottom');
                btn.innerHTML = '<span aria-hidden="true">↓</span><span>Back to bottom</span>';
                btn.hidden = true;
                btn.addEventListener('click', () => {
                    const activeScroller = controllers.get(parent)?.activeScroller;
                    if (activeScroller) {
                        activeScroller.scrollTo({ top: activeScroller.scrollHeight, behavior: 'smooth' });
                    }
                });
                parent.appendChild(btn);
            }
            return btn;
        }

        for (const { scrollerId, parentId } of scrollerConfigs) {
            const scroller = document.getElementById(scrollerId);
            const parent = document.getElementById(parentId);
            if (!scroller || !parent) continue;

            if (!controllers.has(parent)) {
                controllers.set(parent, {
                    btn: ensureButton(parent),
                    scrollers: [],
                    activeScroller: null,
                    raf: null
                });
            }
            const ctrl = controllers.get(parent);
            ctrl.scrollers.push(scroller);

            const scheduleUpdate = () => {
                if (ctrl.raf !== null) return;
                ctrl.raf = requestAnimationFrame(() => {
                    ctrl.raf = null;
                    let visibleScroller = null;
                    for (const el of ctrl.scrollers) {
                        if (el.offsetParent !== null && el.clientHeight > 0 && getComputedStyle(el).display !== 'none') {
                            visibleScroller = el;
                            break;
                        }
                    }
                    ctrl.activeScroller = visibleScroller;
                    if (!visibleScroller) {
                        ctrl.btn.hidden = true;
                        ctrl.btn.classList.remove('visible');
                        return;
                    }
                    const gap = visibleScroller.scrollHeight - visibleScroller.scrollTop - visibleScroller.clientHeight;
                    const show = gap > SCROLL_THRESHOLD;
                    ctrl.btn.hidden = !show;
                    ctrl.btn.classList.toggle('visible', show);
                    const composer = parent.querySelector('#terminal-controls, .room-composer');
                    const bottomOffset = (composer?.offsetHeight || 0) + 14;
                    ctrl.btn.style.bottom = `${bottomOffset}px`;
                });
            };

            scroller.addEventListener('scroll', scheduleUpdate, { passive: true });
            new MutationObserver(scheduleUpdate).observe(scroller, { childList: true, subtree: false, attributes: true, attributeFilter: ['style'] });
            if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleUpdate).observe(scroller);
            window.addEventListener('resize', scheduleUpdate, { passive: true });
        }
    }

    // 4. Reusable themed Confirm / Prompt dialog modal
    let activeDialogResolver = null;

    function closeGladDialog(result) {
        const overlay = document.getElementById('glad-dialog-overlay');
        if (overlay) overlay.classList.remove('active');
        const resolve = activeDialogResolver;
        activeDialogResolver = null;
        if (resolve) resolve(result);
    }

    function openGladDialog({ mode = 'confirm', title = '', message = '', confirmText = 'Confirm', cancelText = 'Cancel', danger = false, defaultValue = '', placeholder = '' } = {}) {
        const overlay = document.getElementById('glad-dialog-overlay');
        const titleEl = document.getElementById('glad-dialog-title');
        const msgEl = document.getElementById('glad-dialog-message');
        const inputWrap = document.getElementById('glad-dialog-input-wrap');
        const inputEl = document.getElementById('glad-dialog-input');
        const confirmBtn = document.getElementById('glad-dialog-confirm');
        const cancelBtn = document.getElementById('glad-dialog-cancel');
        if (!overlay || !confirmBtn || !cancelBtn) {
            return Promise.resolve(mode === 'prompt' ? window.prompt(title || message, defaultValue) : window.confirm(message || title));
        }

        if (activeDialogResolver) closeGladDialog(mode === 'prompt' ? null : false);

        titleEl.textContent = title || (mode === 'prompt' ? 'Input' : 'Confirm');
        msgEl.textContent = message || '';
        msgEl.hidden = !message;
        inputWrap.hidden = mode !== 'prompt';
        inputEl.value = defaultValue || '';
        inputEl.placeholder = placeholder || '';
        confirmBtn.textContent = confirmText;
        confirmBtn.classList.toggle('danger', Boolean(danger));
        confirmBtn.classList.toggle('primary', !danger);
        cancelBtn.textContent = cancelText;

        overlay.classList.add('active');
        requestAnimationFrame(() => {
            if (mode === 'prompt') {
                inputEl.focus();
                inputEl.select();
            } else {
                confirmBtn.focus();
            }
        });

        return new Promise(resolve => {
            activeDialogResolver = resolve;
            const onConfirm = () => closeGladDialog(mode === 'prompt' ? inputEl.value : true);
            const onCancel = () => closeGladDialog(mode === 'prompt' ? null : false);
            confirmBtn.onclick = onConfirm;
            cancelBtn.onclick = onCancel;
            overlay.onclick = event => { if (event.target === overlay) onCancel(); };
            inputEl.onkeydown = event => {
                if (event.key === 'Enter' && !event.isComposing) {
                    event.preventDefault();
                    onConfirm();
                }
            };
        });
    }

    window.gladConfirmDialog = options => openGladDialog({ ...options, mode: 'confirm' });
    window.gladPromptDialog = options => openGladDialog({ ...options, mode: 'prompt' });

    // 5. Global Escape handler to close the topmost open modal
    function isOverlayOpen(el) {
        if (!el) return false;
        if (el.classList.contains('active')) return true;
        return el.style.display === 'flex' || el.style.display === 'block';
    }

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;

        if (isOverlayOpen(document.getElementById('glad-dialog-overlay'))) {
            event.preventDefault();
            closeGladDialog(document.getElementById('glad-dialog-input-wrap')?.hidden ? false : null);
            return;
        }
        if (isOverlayOpen(document.getElementById('antigravity-subagents-overlay'))) {
            event.preventDefault();
            window.gladAntigravitySubagents?.closeModal();
            return;
        }
        if (isOverlayOpen(document.getElementById('room-mcp-share-overlay'))) {
            event.preventDefault();
            if (typeof closeRoomMcpShare === 'function') closeRoomMcpShare();
            return;
        }
        if (isOverlayOpen(document.getElementById('session-speed-overlay'))) {
            event.preventDefault();
            if (typeof closeSessionSpeed === 'function') closeSessionSpeed();
            return;
        }
        if (isOverlayOpen(document.getElementById('room-context-overlay'))) {
            event.preventDefault();
            if (typeof closeRoomEntryContext === 'function') closeRoomEntryContext();
            return;
        }
        if (isOverlayOpen(document.getElementById('room-quotes-overlay'))) {
            event.preventDefault();
            if (typeof closeRoomQuoteBundle === 'function') closeRoomQuoteBundle();
            return;
        }
        if (isOverlayOpen(document.getElementById('room-members-overlay'))) {
            event.preventDefault();
            if (typeof closeRoomMembers === 'function') closeRoomMembers();
            return;
        }
        if (isOverlayOpen(document.getElementById('claude-info-overlay'))) {
            event.preventDefault();
            if (typeof closeClaudeInfo === 'function') closeClaudeInfo();
            return;
        }
        if (isOverlayOpen(document.getElementById('settings-modal-overlay'))) {
            event.preventDefault();
            if (typeof closeSettings === 'function') closeSettings();
            return;
        }
        if (isOverlayOpen(document.getElementById('schedule-modal-overlay'))) {
            event.preventDefault();
            if (typeof closeScheduleModal === 'function') closeScheduleModal();
            return;
        }
        if (isOverlayOpen(document.getElementById('usage-source-overlay'))) {
            event.preventDefault();
            if (typeof closeUsageSourceModal === 'function') closeUsageSourceModal();
            return;
        }
        if (isOverlayOpen(document.getElementById('skill-hall-overlay'))) {
            event.preventDefault();
            if (typeof closeSkillHall === 'function') closeSkillHall();
            return;
        }
        if (isOverlayOpen(document.getElementById('modal-overlay'))) {
            event.preventDefault();
            if (typeof closeToolModal === 'function') closeToolModal();
        }
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initScrollToBottomButtons);
    } else {
        initScrollToBottomButtons();
    }
})();
