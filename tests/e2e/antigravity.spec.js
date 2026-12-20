const { conversationView, closeConversation } = require('./helpers/conversation');
const { test, expect } = require('@playwright/test');

async function createSession(page) {
  const response = await page.request.post('/api/sessions', { data: { toolKey: 'antigravity' } });
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.locator(`.session-card[data-session-id="${id}"]`).getByRole('button', { name: 'Connect' }).click();
  await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle' && activeSessionHydrated);
  await expect((await conversationView(page)).locator('#antigravity-control-panel')).toBeVisible();
  return id;
}
async function send(page, text) {
  await (await conversationView(page)).locator('#cmd-input').fill(text);
  await (await conversationView(page)).locator('#send-btn').click();
  await expect((await conversationView(page)).locator('#cmd-input')).toHaveValue('');
}
async function expandWorkAncestors(item) {
  await expect(item).toBeAttached();
  const ancestors = item.locator('xpath=ancestor::details');
  for (const ancestor of await ancestors.all()) {
    if (!await ancestor.evaluate(details => details.open)) await ancestor.locator(':scope > summary').click();
  }
}

test('Antigravity is offered in the lobby, sends native messages and reconnects with history', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await createSession(page);
  try {
    await expect((await conversationView(page)).locator('#codex-control-panel')).not.toBeVisible();
    await expect((await conversationView(page)).locator('#claude-control-panel')).not.toBeVisible();
    await expect((await conversationView(page)).locator('#antigravity-control-panel')).not.toContainText('Fork');
    await expect((await conversationView(page)).locator('#antigravity-control-panel')).not.toContainText('Fast');
    await send(page, 'Hello Antigravity');
    await expect((await conversationView(page)).locator('#antigravity-chat-container')).toContainText('AGY fixture reply: Hello Antigravity');
    const nativeId = await (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId);
    expect(nativeId).toBeTruthy();
    await (await conversationView(page)).evaluate(() => { window.__oldAgySocket = currentSocket; currentSocket.close(); });
    await (await conversationView(page)).waitForFunction(() => currentSocket !== window.__oldAgySocket && currentSocket?.readyState === WebSocket.OPEN);
    await expect((await conversationView(page)).locator('#antigravity-chat-container .codex-message-block.user')).toHaveCount(1);
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId)).toBe(nativeId);
    await send(page, 'Reply after reconnect');
    await expect((await conversationView(page)).locator('#antigravity-chat-container')).toContainText('AGY fixture reply: Reply after reconnect');
    if (await (await conversationView(page)).locator('#back-btn').isVisible()) await closeConversation(page);
    await page.getByTitle('New AI session').click();
    await expect(page.locator('.tool-item').filter({ hasText: 'Antigravity' })).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity shows native tool details, reasoning, plans and exact permission choices', async ({ page }) => {
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', event => { try { sent.push(JSON.parse(String(event.payload))); } catch (_) {} }));
  const id = await createSession(page);
  try {
    await send(page, 'agy-tool');
    const tool = (await conversationView(page)).locator('#antigravity-chat-container .antigravity-tool').last();
    await expandWorkAncestors(tool);
    await expect(tool).toBeVisible();
    await tool.locator(':scope > summary').click();
    await expect.poll(() => sent.some(message => message.type === 'antigravity-detail-request' && message.ids?.length)).toBe(true);
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityMessages.some(item => item.kind === 'tool' && item.detailLoaded))).toBe(true);
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    await send(page, 'agy-plan');
    await expandWorkAncestors((await conversationView(page)).locator('#antigravity-chat-container .agent-task-card').last());
    await expect((await conversationView(page)).locator('#antigravity-chat-container .agent-task-card')).toBeVisible();
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    await send(page, 'agy-approval');
    const permission = (await conversationView(page)).locator('#antigravity-chat-container [data-agy-permission]').last();
    await expandWorkAncestors(permission);
    await expect(permission).toBeVisible();
    await expect((await conversationView(page)).locator('#send-btn')).toBeDisabled();
    const option = await permission.locator('[data-agy-permission-option]').first().getAttribute('data-agy-permission-option');
    expect(option).toBeTruthy();
    await permission.locator('[data-agy-permission-option]').first().click();
    await expect.poll(() => sent.filter(message => message.type === 'antigravity-permission').at(-1)?.optionId).toBe(option);
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    expect(sent.filter(message => message.type === 'antigravity-permission').at(-1).decision).toBeUndefined();
    const reasoning = (await conversationView(page)).locator('#antigravity-chat-container .antigravity-reasoning').first();
    await expandWorkAncestors(reasoning);
    await expect(reasoning).toBeVisible();
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity questions accept answers and support cancellation', async ({ page }) => {
  const id = await createSession(page);
  try {
    await send(page, 'agy-question');
    const question = (await conversationView(page)).locator('#antigravity-chat-container [data-agy-question]').last();
    await expect(question).toBeVisible();
    await expect((await conversationView(page)).locator('#send-btn')).toBeDisabled();
    await expect(question.getByRole('spinbutton')).toHaveValue('1');
    await question.getByRole('spinbutton').fill('3');
    const remoteOption = question.locator('[data-agy-question-field="destination"][data-agy-question-option="Remote"]');
    await expect(remoteOption).toBeVisible();
    await remoteOption.click();
    await expect(remoteOption).toHaveAttribute('aria-pressed', 'true');
    await expect(question.locator('[data-agy-question-field="enabled"][data-agy-question-option="true"]')).toHaveAttribute('aria-pressed', 'true');
    const accepted = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${id}/antigravity-user-input`));
    await question.getByRole('button', { name: 'Submit answer' }).click();
    expect((await accepted).ok()).toBe(true);
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityMessages.find(item => item.kind === 'question')?.answers)).toEqual({ count: 3, destination: 'Remote', enabled: true });
    await expect(question).toHaveAttribute('data-agy-question-status', 'answered');
    await expect(question).toContainText('Answered');
    await expect(question).toContainText('Remote');
    await expect(question).toContainText('3');
    await expect(question.locator('input, textarea, select')).toHaveCount(0);
    await send(page, 'agy-question');
    const cancelled = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${id}/antigravity-user-input`));
    await (await conversationView(page)).locator('#antigravity-chat-container [data-agy-question]').last().getByRole('button', { name: 'Cancel question' }).click();
    expect((await cancelled).ok()).toBe(true);
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityMessages.filter(item => item.kind === 'question').map(item => item.questionStatus))).toEqual(['answered', 'cancelled']);
    await expect((await conversationView(page)).locator('#antigravity-chat-container [data-agy-question]').last()).toContainText('Cancelled');
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity rich schema questions render clickable options, pair Other inputs, preserve drafts and submit typed answers', async ({ page }) => {
  const id = await createSession(page);
  try {
    await send(page, 'agy-question-rich');
    const view = await conversationView(page);
    const question = view.locator('#antigravity-chat-container [data-agy-question]').last();
    await expect(question).toBeVisible();
    await expect(question).toHaveAttribute('data-agy-question-status', 'pending');
    await expect(question).toContainText('Waiting for your answer');
    await expect(question).toContainText('2 questions');

    // Paired Other fields collapse into 2 question groups with 0 textareas and 2 compact single-line inputs.
    await expect(question.locator('.agy-question-group')).toHaveCount(2);
    await expect(question.locator('textarea')).toHaveCount(0);
    await expect(question.locator('select')).toHaveCount(0);
    await expect(question.locator('.agy-question-other-input')).toHaveCount(2);

    // Single-select oneOf options render labels, Recommended badge, and descriptions.
    const piOption = question.locator('[data-agy-question-field="q1"][data-agy-question-option="pi05"]');
    const wallOption = question.locator('[data-agy-question-field="q1"][data-agy-question-option="wall_oss"]');
    await expect(piOption).toContainText('Pi0.5');
    await expect(piOption).toContainText('Recommended');
    await expect(piOption).toContainText('Latest stable checkpoint');
    await expect(wallOption).toContainText('Wall-OSS c3.0');
    await expect(wallOption).toContainText('Experimental build');

    // Single-select + paired Other clear each other cleanly.
    const q1Other = question.locator('input[name="q1_other"]');
    await piOption.click();
    await expect(piOption).toHaveAttribute('aria-pressed', 'true');
    await q1Other.fill('Custom checkpoint');
    await expect(piOption).toHaveAttribute('aria-pressed', 'false');
    await wallOption.click();
    await expect(wallOption).toHaveAttribute('aria-pressed', 'true');
    await expect(q1Other).toHaveValue('');

    // Multi-select array options toggle independently and coexist with paired Other.
    const clearOption = question.locator('[data-agy-question-field="q2"][data-agy-question-option="workspace_clear"]');
    const homeOption = question.locator('[data-agy-question-field="q2"][data-agy-question-option="home_zero"]');
    const q2Other = question.locator('input[name="q2_other"]');
    await clearOption.click();
    await homeOption.click();
    await q2Other.fill('Check E-stop first');
    await expect(clearOption).toHaveAttribute('aria-pressed', 'true');
    await expect(homeOption).toHaveAttribute('aria-pressed', 'true');
    await expect(q2Other).toHaveValue('Check E-stop first');

    // Draft selections survive streaming updates / re-renders.
    await view.evaluate(() => applyAntigravityEvent({ type: 'state', state: { status: 'waiting_input' } }));
    await expect(wallOption).toHaveAttribute('aria-pressed', 'true');
    await expect(clearOption).toHaveAttribute('aria-pressed', 'true');
    await expect(homeOption).toHaveAttribute('aria-pressed', 'true');
    await expect(q2Other).toHaveValue('Check E-stop first');

    const submitted = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${id}/antigravity-user-input`));
    await question.getByRole('button', { name: 'Submit answer' }).click();
    const response = await submitted;
    expect(response.ok()).toBe(true);
    expect(JSON.parse(response.request().postData() || '{}').answers).toEqual({
      q1: 'wall_oss',
      q2: ['workspace_clear', 'home_zero'],
      q2_other: 'Check E-stop first'
    });
    await view.waitForFunction(() => antigravityState.status === 'idle');
    await expect(question).toHaveAttribute('data-agy-question-status', 'answered');
    await expect(question).toContainText('Answered');
    await expect(question).toContainText('Wall-OSS c3.0');
    await expect(question).toContainText('Workspace clear');
    await expect(question).toContainText('Home before start');
    await expect(question).toContainText('Check E-stop first');
    await expect(question.locator('input, textarea')).toHaveCount(0);
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity config options update dynamically and native history restores a conversation', async ({ page }) => {
  const id = await createSession(page);
  try {
    await expect((await conversationView(page)).locator('#antigravity-model-panel')).not.toBeVisible();
    await (await conversationView(page)).locator('#antigravity-model-btn').click();
    await expect((await conversationView(page)).locator('#antigravity-model-btn')).toHaveAttribute('aria-expanded', 'true');
    const config = (await conversationView(page)).locator('#antigravity-model-panel [data-agy-config="model"]');
    await expect(config).toBeHidden();
    const options = await config.locator('option').evaluateAll(options => options.map(option => option.value));
    expect(options.length).toBeGreaterThan(1);
    const current = await config.inputValue();
    const selected = options.find(value => value !== current);
    const settings = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith(`/api/sessions/${id}/antigravity-settings`));
    await (await conversationView(page)).locator(`#antigravity-model-panel [data-agy-config-choice="model"][data-agy-value="${selected}"]`).click();
    expect((await settings).ok()).toBe(true);
    await expect(config).toHaveValue(selected);
    await expect((await conversationView(page)).locator(`#antigravity-model-panel [data-agy-config-choice="model"][data-agy-value="${selected}"]`)).toHaveAttribute('aria-pressed', 'true');
    await (await conversationView(page)).locator('#antigravity-model-btn').click();
    await expect((await conversationView(page)).locator('#antigravity-model-panel')).not.toBeVisible();
    await (await conversationView(page)).locator('#antigravity-commands-btn').click();
    await expect((await conversationView(page)).locator('#antigravity-command-panel')).toContainText('/plan');
    await (await conversationView(page)).locator('#antigravity-command-panel [data-agy-command="plan"]').click();
    await expect((await conversationView(page)).locator('#cmd-input')).toHaveValue('/plan');
    await (await conversationView(page)).locator('#cmd-input').fill('');
    await (await conversationView(page)).locator('#antigravity-status-btn').click();
    await expect((await conversationView(page)).locator('#antigravity-chat-container .antigravity-status')).toContainText('75% remaining');
    const originalNative = await (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId);
    await (await conversationView(page)).locator('#antigravity-resume-btn').click();
    const panel = (await conversationView(page)).locator('#antigravity-resume-panel');
    await expect(panel.locator('[data-agy-resume]').first()).toBeVisible();
    const native = await panel.locator('[data-agy-resume]').first().getAttribute('data-agy-resume');
    await panel.locator('[data-agy-preview]').first().click();
    await expect(panel.locator('#antigravity-history-preview .codex-message-block')).not.toHaveCount(0);
    expect(await (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId)).toBe(originalNative);
    const resumed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith(`/api/sessions/${id}/antigravity-resume`));
    await panel.locator('[data-agy-resume]').first().click();
    expect((await resumed).ok()).toBe(true);
    await expect(panel).not.toBeVisible();
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId)).toBe(native);
    await send(page, 'Continue restored conversation');
    await expect((await conversationView(page)).locator('#antigravity-chat-container')).toContainText('AGY fixture reply: Continue restored conversation');
    await page.goto(`/?embed=1&embedSession=${id}`, { waitUntil: 'networkidle' });
    await expect((await conversationView(page)).locator('#antigravity-chat-container')).toBeVisible();
    await expect.poll(async () => (await conversationView(page)).evaluate(() => antigravityState.nativeConversationId)).toBe(native);
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity renders in tiled workspaces and opens pending native approvals', async ({ page }) => {
  test.skip(page.viewportSize().width < 920, 'Tiled workspace requires desktop width');
  const id = await createSession(page);
  try {
    await send(page, 'agy-approval');
    const permission = (await conversationView(page)).locator('#antigravity-chat-container [data-agy-permission]');
    await expandWorkAncestors(permission);
    await expect(permission).toBeVisible();
    await page.evaluate(() => toggleTiledMode());
    const tile = page.locator(`.tile-session-window[data-session-id="${id}"]`);
    await expect(tile.locator('.antigravity-conversation')).toBeVisible();
    await expect(tile.locator('[data-agy-permission-option]').first()).toBeDisabled();
    await tile.locator('.tile-approval-alert').click();
    await expect((await conversationView(page)).locator('#antigravity-control-panel')).toBeVisible();
    await expect((await conversationView(page)).locator('#antigravity-chat-container [data-agy-permission] button').first()).toBeEnabled();
    await (await conversationView(page)).locator('#antigravity-chat-container [data-agy-permission] button').first().click();
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity compacts through its advertised native command and keeps progress in history and tiles', async ({ page }) => {
  const phases = [];
  page.on('websocket', socket => {
    socket.on('framereceived', event => {
      try {
        const payload = JSON.parse(String(event.payload));
        if (payload.type === 'antigravity-event' && payload.event?.message?.kind === 'compaction') phases.push(payload.event.message.compactionStatus);
      } catch (_) {}
    });
  });
  const id = await createSession(page);
  try {
    await send(page, 'Prepare the conversation for compaction');
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle');
    const usersBefore = await (await conversationView(page)).evaluate(() => antigravityMessages.filter(item => item.kind === 'user').length);
    const compact = (await conversationView(page)).locator('#antigravity-compact-btn');
    await expect(compact).toBeVisible();
    await expect(compact).toBeEnabled();
    const compactResponse = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith(`/api/sessions/${id}/antigravity-compact`));
    await compact.click();
    expect((await compactResponse).ok()).toBe(true);
    const card = (await conversationView(page)).locator('#antigravity-chat-container .antigravity-compaction-card').last();
    await expect(card).toHaveAttribute('data-agy-compaction-phase', 'completed');
    await expect(card).toContainText('Context compacted');
    await (await conversationView(page)).waitForFunction(() => antigravityState.status === 'idle' && !antigravityState.compacting);
    await expect(compact).toBeEnabled();
    expect(phases).toContain('in_progress');
    expect(phases).toContain('completed');
    expect(await (await conversationView(page)).evaluate(() => antigravityMessages.filter(item => item.kind === 'user').length)).toBe(usersBefore);
    const history = await (await page.request.get(`/api/sessions/${id}/history`)).json();
    expect(history.text).not.toContain('User: /compact');

    await (await conversationView(page)).evaluate(() => { window.__beforeCompactionReconnect = currentSocket; currentSocket.close(); });
    await (await conversationView(page)).waitForFunction(() => currentSocket !== window.__beforeCompactionReconnect && currentSocket?.readyState === WebSocket.OPEN);
    await expect(card).toHaveAttribute('data-agy-compaction-phase', 'completed');
    if (page.viewportSize().width >= 920) {
      await page.evaluate(() => toggleTiledMode());
      const tile = page.locator(`.tile-session-window[data-session-id="${id}"]`);
      await expect(tile.locator('.antigravity-compaction-card')).toHaveAttribute('data-agy-compaction-phase', 'completed');
      await expect(tile.locator('.antigravity-compaction-card')).toContainText('Context compacted');
      await expect(tile.locator('.antigravity-compaction-card button')).toHaveCount(0);
    }
  } finally { await page.request.delete(`/api/sessions/${id}`); }
});

test('Antigravity compaction cards distinguish running, completed, failed and stopped phases in read-only previews', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  const phases = await (await conversationView(page)).evaluate(() => {
    const messages = ['in_progress', 'completed', 'failed', 'cancelled'].map((status, index) => ({ id: `compaction-${index}`, kind: 'compaction', compactionStatus: status }));
    const host = document.createElement('div');
    host.innerHTML = buildAntigravityConversationHtml(messages, [], { status: 'idle' });
    makeTileConversationReadOnly(host);
    return Array.from(host.querySelectorAll('.antigravity-compaction-card')).map(card => ({ phase: card.dataset.agyCompactionPhase, title: card.querySelector('.codex-compaction-title').textContent, running: card.classList.contains('running'), controls: card.querySelectorAll('button, input, select').length }));
  });
  expect(phases).toEqual([
    { phase: 'running', title: 'Compacting context', running: true, controls: 0 },
    { phase: 'completed', title: 'Context compacted', running: false, controls: 0 },
    { phase: 'failed', title: 'Compaction failed', running: false, controls: 0 },
    { phase: 'cancelled', title: 'Compaction stopped', running: false, controls: 0 }
  ]);
});
