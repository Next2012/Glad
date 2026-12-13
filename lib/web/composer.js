        const inputEl = document.getElementById('cmd-input');
        const attachmentFileInput = document.getElementById('attachment-file-input');
        const attachmentStrip = document.getElementById('attachment-strip');
        let selectedImageAttachments = [];
        let selectedFileAttachments = [];
        let keepTerminalBottomForNextInput = false;
        const composerActionTooltip = document.getElementById('composer-action-tooltip');
        let composerActionTooltipTimer = null;
        let composerTouchGesture = null;
        let composerTooltipControl = null;
        let suppressTouchFocusUntil = 0;
        let composerPendingSend = null;

        // Draft ownership follows the conversation, including asynchronous uploads.
        const composerDrafts = new Map();
        const composerUploadOwners = new Map();
        function refreshUploadedDraft(sessionId) {
            if (activeSessionId === sessionId) renderComposerAttachments();
            else window.gladTabs?.refreshDraft('session', sessionId);
        }

        function saveComposerDraft() {
            if (!activeSessionId) return;
            composerDrafts.set(activeSessionId, { text: inputEl.value, height: inputEl.style.height,
                images: selectedImageAttachments, files: selectedFileAttachments,
                codexSkill: selectedCodexSkill, claudeSkill: selectedClaudeSkill,
                codexQuestions: new Map([...codexQuestionDrafts].filter(([key]) => key.startsWith(`${activeSessionId}:`))),
                claudeQuestions: new Map([...claudeQuestionDrafts].filter(([key]) => key.startsWith(`${activeSessionId}:`))) });
        }
        function restoreComposerDraft(id) {
            const draft = composerDrafts.get(id) || window.gladTabs?.takeDraft?.('session', id) || {};
            composerDrafts.set(id, draft);
            inputEl.value = draft.text || '';
            inputEl.style.height = draft.height || '38px';
            selectedImageAttachments = draft.images || [];
            selectedFileAttachments = draft.files || [];
            selectedCodexSkill = draft.codexSkill || null;
            selectedClaudeSkill = draft.claudeSkill || null;
            for (const [key, value] of draft.codexQuestions || []) codexQuestionDrafts.set(key, value);
            for (const [key, value] of draft.claudeQuestions || []) claudeQuestionDrafts.set(key, value);
            renderComposerAttachments();
            renderComposerSkillPrefix();
        }

        function composerSocketConnected() {
            return Boolean(currentSocket && currentSocket.readyState === WebSocket.OPEN);
        }

        function composerSendInFlight() {
            return Boolean(composerPendingSend);
        }

        function composerExecutionInProgress() {
            if (composerPendingSend) return true;
            if (isClaudeSession()) return claudeStatus === 'thinking' || claudeStatusPending || Boolean(claudeState.statusReading);
            if (isCodexSession()) return !codexComposerReady();
            if (isAntigravitySession()) return !(antigravityReadyForInput() || antigravityCanSteer());
            return false;
        }

        function syncComposerSendState() {
            window.gladTabView?.report();
            const sendButton = document.getElementById('send-btn');
            const structured = isClaudeSession() || isCodexSession() || isAntigravitySession();
            const disconnected = structured && !composerSocketConnected();
            const restoring = structured && !activeSessionHydrated;
            const awaitingConfirmation = composerSendInFlight();
            const steering = activeSessionHydrated && (isCodexSession() ? codexCanSteer() : isAntigravitySession() ? antigravityCanSteer() : false);
            const executing = composerExecutionInProgress();
            sendButton.disabled = disconnected || restoring || executing;
            setActionButtonLabel(sendButton, steering ? 'Add instruction' : 'Send');
            document.body.classList.toggle('composer-steering', steering);
            if (isCodexSession() || isAntigravitySession()) inputEl.placeholder = steering
                ? 'Add an instruction to the current turn...'
                : isCodexSession() ? 'Message Codex...' : 'Message Antigravity...';
            sendButton.title = disconnected ? 'Session connection unavailable'
                : restoring ? 'Waiting for the restored conversation snapshot'
                    : awaitingConfirmation ? 'Waiting for the sending result'
                        : executing ? 'Wait for the current run to finish' : steering ? 'Add instruction to the current turn' : 'Send';
            sendButton.setAttribute('aria-label', disconnected ? 'Send disabled while disconnected'
                : restoring ? 'Send disabled while restoring conversation'
                    : awaitingConfirmation ? 'Send disabled while awaiting confirmation'
                        : executing ? 'Send disabled while running' : steering ? 'Add instruction' : 'Send');
        }

        function beginComposerSend(payload, draft) {
            if (!composerSocketConnected()) {
                syncComposerSendState();
                alert('The session is not connected. Your message has been kept.');
                return false;
            }
            if ((isClaudeSession() || isCodexSession() || isAntigravitySession()) && !activeSessionHydrated) {
                syncComposerSendState();
                showAppToast('The conversation is being restored. Your draft has been kept.');
                return false;
            }
            const clientMessageId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            composerPendingSend = { ...draft, clientMessageId };
            renderComposerAttachments();
            try {
                currentSocket.send(JSON.stringify({ ...payload, clientMessageId }));
            } catch (error) {
                composerPendingSend = null;
                renderComposerAttachments();
                syncComposerSendState();
                alert(`Unable to send: ${error.message}`);
                return false;
            }
            syncComposerSendState();
            return true;
        }

        function handleComposerSendResult(message) {
            if (!composerPendingSend || message.clientMessageId !== composerPendingSend.clientMessageId) return;
            const pending = composerPendingSend;
            composerPendingSend = null;
            if (message.accepted) {
                if (inputEl.value === pending.text) {
                    inputEl.value = '';
                    inputEl.style.height = '38px';
                }
                const imageIds = new Set(pending.imageIds || []);
                const fileIds = new Set(pending.fileIds || []);
                selectedImageAttachments.splice(0, selectedImageAttachments.length, ...selectedImageAttachments.filter(item => !imageIds.has(item.id)));
                selectedFileAttachments.splice(0, selectedFileAttachments.length, ...selectedFileAttachments.filter(item => !fileIds.has(item.id)));
                if (pending.skillPath && selectedCodexSkill?.path === pending.skillPath) selectedCodexSkill = null;
                if (pending.claudeSkill && selectedClaudeSkill?.name === pending.claudeSkill) selectedClaudeSkill = null;
                renderComposerAttachments();
                renderComposerSkillPrefix();
                if (isCodexSession()) renderCodexChat();
            } else {
                if (!inputEl.value && pending.text) {
                    inputEl.value = pending.text;
                    inputEl.style.height = 'auto';
                    inputEl.style.height = Math.min(inputEl.scrollHeight, 150) + 'px';
                }
                renderComposerAttachments();
                alert(`Unable to send: ${message.error || 'Unknown provider error'}`);
            }
            syncComposerSendState();
        }

        function handleComposerSocketOpen() {
            syncComposerSendState();
        }

        function handleComposerSocketClose(event) {
            activeSessionHydrated = false;
            const unconfirmed = Boolean(composerPendingSend);
            if (composerPendingSend) {
                composerPendingSend = null;
                renderComposerAttachments();
            }
            syncComposerSendState();
            if (event?.code === 1009) {
                showAppToast(`A message was too large and the connection closed.${unconfirmed ? ' Sending result is unconfirmed.' : ''} Your draft has been kept.`);
            } else if (unconfirmed) {
                showAppToast('Sending result is unconfirmed: the connection closed. Your draft has been kept; check the conversation before sending again.');
            }
        }

        function resetComposerSendState() {
            composerPendingSend = null;
            renderComposerAttachments();
            syncComposerSendState();
        }

        function composerActionControl(target) {
            const control = target instanceof Element ? target.closest('button, label') : null;
            if (!control || !document.getElementById('terminal-controls').contains(control)) return null;
            return control.querySelector('.action-icon') ? control : null;
        }

        function composerActionName(control) {
            return control?.querySelector('.action-label')?.textContent?.trim()
                || control?.getAttribute('aria-label')
                || control?.getAttribute('title')
                || '';
        }

        function hideComposerActionTooltip() {
            clearTimeout(composerActionTooltipTimer);
            composerActionTooltipTimer = null;
            composerActionTooltip.classList.remove('visible');
            composerTooltipControl = null;
        }

        function showComposerActionTooltip(control, autoHide = false) {
            const label = composerActionName(control);
            if (!label) return;
            clearTimeout(composerActionTooltipTimer);
            composerActionTooltip.textContent = label;
            composerActionTooltip.classList.add('visible');
            composerTooltipControl = control;
            positionComposerActionTooltip(control);
            if (autoHide) composerActionTooltipTimer = setTimeout(hideComposerActionTooltip, 1400);
        }

        // 按钮状态更新时同步现有提示，保留手机的自动隐藏计时。
        function refreshComposerActionTooltip(control) {
            if (composerTooltipControl !== control || !composerActionTooltip.classList.contains('visible')) return;
            composerActionTooltip.textContent = composerActionName(control);
            positionComposerActionTooltip(control);
        }

        function positionComposerActionTooltip(control) {
            const controlBox = control.getBoundingClientRect();
            const tooltipBox = composerActionTooltip.getBoundingClientRect();
            const left = Math.max(8, Math.min(window.innerWidth - tooltipBox.width - 8,
                controlBox.left + controlBox.width / 2 - tooltipBox.width / 2));
            const above = controlBox.top - tooltipBox.height - 8;
            composerActionTooltip.style.left = `${left}px`;
            composerActionTooltip.style.top = `${above >= 8 ? above : controlBox.bottom + 8}px`;
        }

        const terminalControls = document.getElementById('terminal-controls');
        terminalControls.addEventListener('focusin', event => {
            if (performance.now() < suppressTouchFocusUntil) return;
            const control = composerActionControl(event.target);
            if (control) showComposerActionTooltip(control);
        });
        terminalControls.addEventListener('focusout', hideComposerActionTooltip);
        terminalControls.addEventListener('pointerover', event => {
            const control = composerActionControl(event.target);
            if (control && event.pointerType !== 'touch') showComposerActionTooltip(control);
        });
        terminalControls.addEventListener('pointerout', event => {
            const control = composerActionControl(event.target);
            if (control && !control.contains(event.relatedTarget)) hideComposerActionTooltip();
        });
        terminalControls.addEventListener('pointerdown', event => {
            const control = composerActionControl(event.target);
            if (control && event.pointerType === 'touch') {
                composerTouchGesture = { pointerId: event.pointerId, control, x: event.clientX, y: event.clientY, moved: false };
                suppressTouchFocusUntil = performance.now() + 800;
                hideComposerActionTooltip();
            }
        });
        terminalControls.addEventListener('pointermove', event => {
            if (!composerTouchGesture || event.pointerId !== composerTouchGesture.pointerId) return;
            if (Math.hypot(event.clientX - composerTouchGesture.x, event.clientY - composerTouchGesture.y) > 8) {
                composerTouchGesture.moved = true;
                hideComposerActionTooltip();
            }
        });
        terminalControls.addEventListener('pointerup', event => {
            if (!composerTouchGesture || event.pointerId !== composerTouchGesture.pointerId) return;
            const gesture = composerTouchGesture;
            composerTouchGesture = null;
            suppressTouchFocusUntil = performance.now() + 800;
            if (!gesture.moved) showComposerActionTooltip(gesture.control, true);
        });
        terminalControls.addEventListener('pointercancel', () => {
            composerTouchGesture = null;
            hideComposerActionTooltip();
        });
        terminalControls.addEventListener('scroll', hideComposerActionTooltip, true);

        function isStructuredImageAttachmentAvailable() {
            return isClaudeSession() || isCodexSession() || isAntigravitySession();
        }

        function isSupportedImageFile(file) {
            const type = String(file?.type || '').toLowerCase();
            const name = String(file?.name || '').toLowerCase();
            return ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)
                || /\.(png|jpe?g|gif|webp)$/.test(name);
        }

        function syncComposerButtonState() {
            const timerOpen = document.getElementById('timed-send-panel').classList.contains('active');
            document.getElementById('schedule-send-btn').classList.toggle('active', timerOpen);
            document.getElementById('attachment-btn').classList.toggle('active', selectedImageAttachments.length + selectedFileAttachments.length > 0);
        }

        function renderComposerAttachments() {
            const pendingIds = new Set([
                ...(composerPendingSend?.imageIds || []), ...(composerPendingSend?.fileIds || [])
            ]);
            const chip = (item, kind) => `<div class="attachment-chip ${kind}${item.uploading ? ' uploading' : ''}"><svg class="attachment-chip-icon action-icon" aria-hidden="true"><use href="#icon-${kind === 'image' ? 'image' : 'file'}"></use></svg><span class="attachment-chip-content"><span class="attachment-chip-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>${item.uploading ? `<span class="attachment-progress${item.progressKnown ? '' : ' estimated'}"><span style="width:${Math.max(0, Math.min(100, item.progress || 0))}%"></span></span><span class="attachment-status">${escapeHtml(item.status || `Uploading ${kind}…`)}</span>` : ''}</span><button class="attachment-remove" type="button" title="Remove ${kind}" aria-label="Remove ${escapeHtml(item.name)}" onclick="${kind === 'image' ? 'removeImageAttachment' : 'removeFileAttachment'}('${item.id}')"${pendingIds.has(item.id) ? ' disabled' : ''}>×</button></div>`;
            attachmentStrip.innerHTML = [
                ...selectedImageAttachments.map(item => chip(item, 'image')),
                ...selectedFileAttachments.map(item => chip(item, 'file'))
            ].join('');
            const count = selectedImageAttachments.length + selectedFileAttachments.length;
            attachmentStrip.classList.toggle('active', count > 0);
            document.getElementById('attachment-summary').textContent = count ? `${count} attachment${count === 1 ? '' : 's'}` : '';
            syncComposerButtonState();
            updateTerminalControlsHeight();
        }

        window.removeImageAttachment = async function(attachmentId) {
            const attachment = selectedImageAttachments.find(item => item.id === attachmentId);
            selectedImageAttachments.splice(0, selectedImageAttachments.length, ...selectedImageAttachments.filter(item => item.id !== attachmentId));
            renderComposerAttachments();
            if (!attachment) return;
            clearInterval(attachment.indicatorTimer);
            attachment.abortUpload?.();
            if (attachment.uploading) return;
            try {
                await fetchWithTimeout(`/api/sessions/${attachment.sessionId}/attachments/images/${encodeURIComponent(attachment.id)}`, { method: 'DELETE' });
            } catch (_) {
                // The server also removes all attachments when the session ends.
            }
        };

        window.removeFileAttachment = async function(attachmentId) {
            const attachment = selectedFileAttachments.find(item => item.id === attachmentId);
            selectedFileAttachments.splice(0, selectedFileAttachments.length, ...selectedFileAttachments.filter(item => item.id !== attachmentId));
            renderComposerAttachments();
            if (!attachment) return;
            attachment.abortUpload?.();
            if (attachment.uploading) return;
            try {
                await fetchWithTimeout(`/api/sessions/${attachment.sessionId}/attachments/files/${encodeURIComponent(attachment.id)}`, { method: 'DELETE' });
            } catch (_) {}
        };

        async function clearComposerAttachments() {
            const pending = selectedImageAttachments.slice();
            const pendingFiles = selectedFileAttachments.slice();
            selectedImageAttachments.length = 0;
            selectedFileAttachments.length = 0;
            renderComposerAttachments();
            for (const item of pending) item.abortUpload?.();
            for (const item of pendingFiles) item.abortUpload?.();
            await Promise.all(pending.filter(item => !item.uploading).map(item => fetchWithTimeout(
                `/api/sessions/${item.sessionId}/attachments/images/${encodeURIComponent(item.id)}`,
                { method: 'DELETE' }
            ).catch(() => null)));
            await Promise.all(pendingFiles.filter(item => !item.uploading).map(item => fetchWithTimeout(
                `/api/sessions/${item.sessionId}/attachments/files/${encodeURIComponent(item.id)}`,
                { method: 'DELETE' }
            ).catch(() => null)));
        }

        const ATTACHMENT_UPLOAD_CHUNK_BYTES = 512 * 1024;

        function uploadImageInChunks(sessionId, file, onProgress) {
            let xhr = null;
            let cancelled = false;
            const uploadId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const chunkTotal = Math.ceil(file.size / ATTACHMENT_UPLOAD_CHUNK_BYTES);
            return {
                abort: () => {
                    cancelled = true;
                    xhr?.abort();
                    void fetch(`/api/sessions/${sessionId}/attachments/images/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => null);
                },
                promise: (async () => {
                    for (let chunkIndex = 0; chunkIndex < chunkTotal; chunkIndex++) {
                        if (cancelled) throw new Error('Image upload cancelled');
                        const start = chunkIndex * ATTACHMENT_UPLOAD_CHUNK_BYTES;
                        const chunk = file.slice(start, Math.min(file.size, start + ATTACHMENT_UPLOAD_CHUNK_BYTES));
                        const result = await new Promise((resolve, reject) => {
                            xhr = new XMLHttpRequest();
                            xhr.open('POST', `/api/sessions/${sessionId}/attachments/images/chunks`);
                            xhr.timeout = 60_000;
                            xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
                            xhr.setRequestHeader('X-Glad-Upload-Id', uploadId);
                            xhr.setRequestHeader('X-Glad-Chunk-Index', String(chunkIndex));
                            xhr.setRequestHeader('X-Glad-Chunk-Total', String(chunkTotal));
                            xhr.onerror = () => reject(new Error('Network error while uploading image'));
                            xhr.ontimeout = () => reject(new Error(`Image upload timed out on chunk ${chunkIndex + 1}/${chunkTotal}`));
                            xhr.onabort = () => reject(new Error('Image upload cancelled'));
                            xhr.onload = () => {
                                let data = {};
                                try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
                                if (xhr.status < 200 || xhr.status >= 300 || !data.success) {
                                    reject(new Error(data.error || `Upload failed (HTTP ${xhr.status})`));
                                    return;
                                }
                                resolve(data);
                            };
                            xhr.send(chunk);
                        });
                        const confirmedBytes = Math.min(file.size, start + chunk.size);
                        onProgress(Math.round((confirmedBytes / file.size) * 100), chunkIndex + 1, chunkTotal);
                        if (result.complete) return result.attachment;
                    }
                    throw new Error('Image upload did not complete');
                })()
            };
        }

        async function uploadImageFiles(files, batchSessionId = activeSessionId, owned = selectedImageAttachments) {
            if (!isStructuredImageAttachmentAvailable()) {
                showAppToast('Image attachments are available only in structured chat mode.', 'info');
                return;
            }
            composerUploadOwners.set(batchSessionId, (composerUploadOwners.get(batchSessionId) || 0) + 1);
            try {
                const batch = Array.from(files);
                for (const file of batch) {
                    const sessionId = batchSessionId;
                    if (file.size > 50 * 1024 * 1024) {
                        showAppToast(`${file.name} is larger than 50 MB.`, 'error');
                        continue;
                    }
                    const chunkTotal = Math.ceil(file.size / ATTACHMENT_UPLOAD_CHUNK_BYTES);
                    const pending = {
                        id: `uploading-${crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`}`,
                        name: file.name || 'image',
                        sessionId,
                        uploading: true,
                        progress: 0,
                        progressKnown: true,
                        status: '0%',
                        abortUpload: null
                    };
                    owned.push(pending);
                    refreshUploadedDraft(batchSessionId);
                    try {
                        const upload = uploadImageInChunks(sessionId, file, progress => {
                            pending.progress = progress;
                            pending.status = `${progress}%`;
                            refreshUploadedDraft(batchSessionId);
                        });
                        pending.abortUpload = upload.abort;
                        const attachment = await upload.promise;
                        const index = owned.indexOf(pending);
                        if (index < 0) {
                            await fetchWithTimeout(`/api/sessions/${sessionId}/attachments/images/${encodeURIComponent(attachment.id)}`, { method: 'DELETE' });
                            continue;
                        }
                        owned[index] = { ...attachment, name: file.name || attachment.name, sessionId };
                        refreshUploadedDraft(batchSessionId);
                    } catch (e) {
                        owned.splice(0, owned.length, ...owned.filter(item => item !== pending));
                        refreshUploadedDraft(batchSessionId);
                        if (e.message === 'Image upload cancelled') continue;
                        showAppToast(`Could not add ${file.name}: ${e.message}`, 'error');
                    }
                }
            } finally {
                const remaining = (composerUploadOwners.get(batchSessionId) || 1) - 1;
                if (remaining) composerUploadOwners.set(batchSessionId, remaining);
                else composerUploadOwners.delete(batchSessionId);
                refreshUploadedDraft(batchSessionId);
            }
        }

        function uploadFileInChunks(sessionId, file, onProgress) {
            let xhr = null;
            let cancelled = false;
            const uploadId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const chunkTotal = Math.ceil(file.size / ATTACHMENT_UPLOAD_CHUNK_BYTES);
            return {
                abort: () => {
                    cancelled = true;
                    xhr?.abort();
                    void fetch(`/api/sessions/${sessionId}/attachments/files/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => null);
                },
                promise: (async () => {
                    for (let chunkIndex = 0; chunkIndex < chunkTotal; chunkIndex++) {
                        if (cancelled) throw new Error('File upload cancelled');
                        const start = chunkIndex * ATTACHMENT_UPLOAD_CHUNK_BYTES;
                        const chunk = file.slice(start, Math.min(file.size, start + ATTACHMENT_UPLOAD_CHUNK_BYTES));
                        const result = await new Promise((resolve, reject) => {
                            xhr = new XMLHttpRequest();
                            xhr.open('POST', `/api/sessions/${sessionId}/attachments/files/chunks`);
                            xhr.timeout = 60_000;
                            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
                            xhr.setRequestHeader('X-Glad-Upload-Id', uploadId);
                            xhr.setRequestHeader('X-Glad-Chunk-Index', String(chunkIndex));
                            xhr.setRequestHeader('X-Glad-Chunk-Total', String(chunkTotal));
                            xhr.setRequestHeader('X-Glad-File-Name', encodeURIComponent(file.name || 'attachment.bin'));
                            xhr.onerror = () => reject(new Error('Network error while uploading file'));
                            xhr.ontimeout = () => reject(new Error(`File upload timed out on chunk ${chunkIndex + 1}/${chunkTotal}`));
                            xhr.onabort = () => reject(new Error('File upload cancelled'));
                            xhr.onload = () => {
                                let data = {};
                                try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
                                if (xhr.status < 200 || xhr.status >= 300 || !data.success) {
                                    reject(new Error(data.error || `Upload failed (HTTP ${xhr.status})`));
                                    return;
                                }
                                resolve(data);
                            };
                            xhr.send(chunk);
                        });
                        onProgress(Math.round((Math.min(file.size, start + chunk.size) / file.size) * 100));
                        if (result.complete) return result.attachment;
                    }
                    throw new Error('File upload did not complete');
                })()
            };
        }

        async function uploadAttachmentFiles(files, batchSessionId = activeSessionId, owned = selectedFileAttachments) {
            composerUploadOwners.set(batchSessionId, (composerUploadOwners.get(batchSessionId) || 0) + 1);
            try {
                const batch = Array.from(files);
                for (const file of batch) {
                    const sessionId = batchSessionId;
                    if (!file.size) {
                        showAppToast(`${file.name || 'File'} is empty.`, 'error');
                        continue;
                    }
                    if (file.size > 50 * 1024 * 1024) {
                        showAppToast(`${file.name} is larger than 50 MB.`, 'error');
                        continue;
                    }
                    const pending = {
                        id: `uploading-${crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`}`,
                        name: file.name || 'attachment.bin',
                        sessionId,
                        uploading: true,
                        progress: 0,
                        progressKnown: true,
                        status: '0%',
                        abortUpload: null
                    };
                    owned.push(pending);
                    refreshUploadedDraft(batchSessionId);
                    try {
                        const upload = uploadFileInChunks(sessionId, file, progress => {
                            pending.progress = progress;
                            pending.status = `${progress}%`;
                            refreshUploadedDraft(batchSessionId);
                        });
                        pending.abortUpload = upload.abort;
                        const attachment = await upload.promise;
                        const index = owned.indexOf(pending);
                        if (index < 0) {
                            await fetchWithTimeout(`/api/sessions/${sessionId}/attachments/files/${encodeURIComponent(attachment.id)}`, { method: 'DELETE' });
                            continue;
                        }
                        owned[index] = { ...attachment, name: file.name || attachment.name, sessionId };
                        refreshUploadedDraft(batchSessionId);
                    } catch (e) {
                        owned.splice(0, owned.length, ...owned.filter(item => item !== pending));
                        refreshUploadedDraft(batchSessionId);
                        if (e.message === 'File upload cancelled') continue;
                        showAppToast(`Could not add ${file.name}: ${e.message}`, 'error');
                    }
                }
            } finally {
                const remaining = (composerUploadOwners.get(batchSessionId) || 1) - 1;
                if (remaining) composerUploadOwners.set(batchSessionId, remaining);
                else composerUploadOwners.delete(batchSessionId);
                refreshUploadedDraft(batchSessionId);
            }
        }

        async function uploadSelectedAttachments(files) {
            const sessionId = activeSessionId;
            const imageOwner = selectedImageAttachments, fileOwner = selectedFileAttachments;
            const selected = Array.from(files || []);
            const images = isStructuredImageAttachmentAvailable()
                ? selected.filter(isSupportedImageFile) : [];
            const regularFiles = selected.filter(file => !images.includes(file));
            if (images.length) await uploadImageFiles(images, sessionId, imageOwner);
            if (regularFiles.length) await uploadAttachmentFiles(regularFiles, sessionId, fileOwner);
        }

        function openTimedSendPanel() {
            if (isClaudeSession()) {
                closeClaudePicker();
                claudeResumePanelOpen = false;
                claudeForkPanelOpen = false;
                document.getElementById('claude-resume-panel').classList.remove('active');
                document.getElementById('claude-fork-panel').classList.remove('active');
            }
            if (isAntigravitySession() && typeof closeAntigravityActionPanels === 'function') {
                closeAntigravityActionPanels();
            }
            initTimedDelaySelectors();
            resetTimedEditor({ keepInput: true });
            document.getElementById('timed-send-panel').classList.add('active');
            updateTimedSendPreview();
            loadTimedInputs();
            syncComposerButtonState();
            updateTerminalControlsHeight();
        }

        function markInputEditStart() {
            keepTerminalBottomForNextInput = keepTerminalBottomForNextInput || isTerminalAtBottom();
        }

        inputEl.addEventListener('beforeinput', markInputEditStart);
        inputEl.addEventListener('input', function() {
            const keepAtBottom = keepTerminalBottomForNextInput || isTerminalAtBottom();
            keepTerminalBottomForNextInput = false;
            this.style.height = 'auto';
            this.style.height = Math.min(this.scrollHeight, 150) + 'px';
            if (keepAtBottom) restoreTerminalBottomSoon();
        });

        function performSend() {
            if (document.getElementById('send-btn').disabled) return;
            const val = inputEl.value;
            const readyImageAttachments = selectedImageAttachments.filter(item => !item.uploading);
            const readyFileAttachments = selectedFileAttachments.filter(item => !item.uploading);
            if (selectedImageAttachments.some(item => item.uploading) || selectedFileAttachments.some(item => item.uploading)) {
                showAppToast('Wait for attachments to finish uploading before sending.', 'info');
                return;
            }
            const hasStructuredContent = Boolean(val.trim() || readyImageAttachments.length || readyFileAttachments.length);
            if (hasStructuredContent && isClaudeSession()) {
                beginComposerSend({
                    type: 'claude-input',
                    text: val,
                    attachmentIds: readyImageAttachments.map(item => item.id),
                    ...(readyFileAttachments.length ? { fileAttachmentIds: readyFileAttachments.map(item => item.id) } : {}),
                    skills: selectedClaudeSkill ? [{ name: selectedClaudeSkill.name, command: selectedClaudeSkill.command }] : []
                }, {
                    text: val,
                    imageIds: readyImageAttachments.map(item => item.id),
                    fileIds: readyFileAttachments.map(item => item.id),
                    claudeSkill: selectedClaudeSkill?.name || ''
                });
                return;
            }
            if (hasStructuredContent && isCodexSession()) {
                if (!codexComposerReady()) return;
                beginComposerSend({
                    type: 'codex-input',
                    ...(codexCanSteer() ? { delivery: 'steer', expectedTurnId: codexState.turnId } : {}),
                    text: val,
                    attachmentIds: readyImageAttachments.map(item => item.id),
                    ...(readyFileAttachments.length ? { fileAttachmentIds: readyFileAttachments.map(item => item.id) } : {}),
                    skills: selectedCodexSkill ? [{ name: selectedCodexSkill.name, path: selectedCodexSkill.path }] : []
                }, {
                    text: val,
                    imageIds: readyImageAttachments.map(item => item.id),
                    fileIds: readyFileAttachments.map(item => item.id),
                    skillPath: selectedCodexSkill?.path || ''
                });
                return;
            }
            if (hasStructuredContent && isAntigravitySession()) {
                if (!(antigravityReadyForInput() || antigravityCanSteer())) return;
                beginComposerSend({
                    type: 'antigravity-input',
                    ...(antigravityCanSteer() ? { delivery: 'steer', expectedTurnId: antigravityState.turnId } : {}),
                    text: val,
                    attachmentIds: readyImageAttachments.map(item => item.id),
                    ...(readyFileAttachments.length ? { fileAttachmentIds: readyFileAttachments.map(item => item.id) } : {})
                }, { text: val, imageIds: readyImageAttachments.map(item => item.id), fileIds: readyFileAttachments.map(item => item.id) });
                return;
            }
            if (!hasStructuredContent && (isClaudeSession() || isCodexSession() || isAntigravitySession())) return;
            if (val || readyFileAttachments.length) {
                if (readyFileAttachments.length) {
                    if (currentSocket && currentSocket.readyState === 1) {
                        currentSocket.send(JSON.stringify({
                            type: 'file-input',
                            text: val,
                            fileAttachmentIds: readyFileAttachments.map(item => item.id)
                        }));
                    }
                    inputEl.value = '';
                    inputEl.style.height = '38px';
                    selectedFileAttachments.length = 0;
                    renderComposerAttachments();
                    return;
                }
                const formattedVal = val.replace(/\n/g, '\r');
                sendWS(formattedVal);
                inputEl.value = '';
                inputEl.style.height = '38px';
                restoreTerminalBottomSoon();
                setTimeout(() => { sendWS('\r'); }, 1000);
            }
        }
