const { conversationView } = require('./helpers/conversation');
const { test, expect } = require('@playwright/test');

async function expectInsideViewport(locator, page) {
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y + Math.min(box.height, viewport.height)).toBeLessThanOrEqual(viewport.height + 1);
}

async function createNamedSession(page, toolKey, name) {
  const created = await page.request.post('/api/sessions', { data: { toolKey } });
  const createdBody = await created.text();
  expect(created.ok(), `Unable to create ${toolKey} session (${created.status()}): ${createdBody}`).toBe(true);
  const { id } = JSON.parse(createdBody);
  const renamed = await page.request.patch(`/api/sessions/${id}`, { data: { name } });
  const renamedBody = await renamed.text();
  expect(renamed.ok(), `Unable to rename session ${id} (${renamed.status()}): ${renamedBody}`).toBe(true);
  return id;
}

async function expectSessionDeleted(page, sessionId) {
  const response = await page.request.get('/api/sessions');
  expect(response.ok()).toBe(true);
  expect((await response.json()).some(session => session.id === sessionId)).toBe(false);
}

async function limitVisibleSessions(page, sessionIds) {
  const visible = new Set(sessionIds);
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const sessions = await response.json();
    await route.fulfill({ response, json: sessions.filter(session => visible.has(session.id)) });
  });
}

test('iOS standalone top bars are anchored for native edge handling', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'iPhone 17 Pro Max', 'iOS standalone regression runs once');

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
  });
  await page.goto('/', { waitUntil: 'networkidle' });

  await expect((await conversationView(page)).locator('html')).toHaveClass(/ios-standalone/);
  const topBars = await page.locator('#lobby-view .header, .usage-nav, #nav-bar, .subview-nav').evaluateAll(elements =>
    elements.map(element => {
      const style = getComputedStyle(element);
      return {
        position: style.position,
        top: style.top,
        backgroundColor: style.backgroundColor
      };
    })
  );
  expect(topBars).toHaveLength(5);
  for (const topBar of topBars) {
    expect(topBar.position).toBe('sticky');
    expect(topBar.top).toBe('0px');
    expect(topBar.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  }
});

test('structured sessions connect through the canonical WebSocket route', async ({ page }) => {
  await page.addInitScript(() => {
    window.__webSocketUrls = [];
    window.WebSocket = class RecordingWebSocket {
      constructor(url) {
        this.url = String(url);
        this.readyState = 0;
        window.__webSocketUrls.push(this.url);
      }
      close() { this.readyState = 3; }
      send() {}
    };
  });
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'codex route/id'; activeToolKey = 'codex';
    initCodexSession(activeSessionId);
  });
  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'claude route/id'; activeToolKey = 'claude-code';
    return initClaudeSession(activeSessionId);
  });

  const host = await (await conversationView(page)).evaluate(() => window.location.host);
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__webSocketUrls.filter(value => new URL(value).pathname === '/ws').map(value => {
    const url = new URL(value);
    return {
      protocol: url.protocol,
      host: url.host,
      pathname: url.pathname,
      sessionId: url.searchParams.get('sessionId')
    };
  }))).toEqual([
    { protocol: 'ws:', host, pathname: '/ws', sessionId: 'codex route/id' },
    { protocol: 'ws:', host, pathname: '/ws', sessionId: 'claude route/id' }
  ]);
});

test('long session titles are truncated without widening the conversation', async ({ page }) => {
  const longTitle = '这是一个很长的会话标题，用于确认标题会显示省略号且不会缩放对话内容。'.repeat(8);
  const sessionId = await createNamedSession(page, 'codex', longTitle);
  await limitVisibleSessions(page, [sessionId]);

  try {
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.locator(`.session-card[data-session-id="${sessionId}"]`).getByRole('button', { name: 'Connect' }).click();

    const title = (await conversationView(page)).locator('#session-title');
    await expect(title).toHaveText(longTitle);
    await expect(title).toHaveCSS('overflow', 'hidden');
    await expect(title).toHaveCSS('text-overflow', 'ellipsis');
    await expect(title).toHaveCSS('white-space', 'nowrap');

    const layout = await (await conversationView(page)).evaluate(() => {
      const rect = id => document.getElementById(id).getBoundingClientRect();
      const terminal = rect('terminal-view');
      const nav = rect('nav-bar');
      const chat = rect('codex-chat-container');
      const title = document.getElementById('session-title');
      return {
        terminalWidth: terminal.width,
        navWidth: nav.width,
        chatWidth: chat.width,
        titleClientWidth: title.clientWidth,
        titleScrollWidth: title.scrollWidth
      };
    });

    expect(layout.titleScrollWidth).toBeGreaterThan(layout.titleClientWidth);
    expect(layout.navWidth).toBeLessThanOrEqual(layout.terminalWidth + 1);
    expect(layout.chatWidth).toBeLessThanOrEqual(layout.terminalWidth + 1);
  } finally {
    await page.request.delete(`/api/sessions/${sessionId}`);
  }
});

test('lobby assets and primary dialogs remain usable', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page).toHaveTitle('Glad - AI Sessions');
  await expect((await conversationView(page)).locator('link[rel="icon"]')).toHaveAttribute('href', 'glad-app-icon.png?v=full-bleed');
  await expect((await conversationView(page)).locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', 'glad-app-icon.png?v=full-bleed');
  await expect((await conversationView(page)).locator('#detail-empty img')).toHaveAttribute('src', 'glad-app-icon.png?v=full-bleed');
  await expect(page.locator('#lobby-view')).toHaveClass(/active/);
  await expect((await conversationView(page)).locator('.header')).toBeVisible();
  await expect(page.locator('#lobby-view .header h1')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible();
  await expect(page.getByTitle('New AI session')).toBeVisible();
  await expect(page.getByTitle('New AI session').locator('svg')).toBeVisible();
  await expect(page.getByTitle('Usage dashboard')).toBeVisible();
  await expect((await conversationView(page)).getByTitle('New scheduled task')).toBeVisible();
  await expect(page.locator('#lobby-tab-sessions')).toHaveText('Sessions');
  await expect(page.locator('#lobby-tab-schedules')).toHaveText('Tasks');

  const headerActionStyles = await (await conversationView(page)).locator('.header-action-btn').evaluateAll(buttons =>
    buttons.map(button => {
      const style = getComputedStyle(button);
      return {
        backgroundColor: style.backgroundColor,
        height: style.height,
        borderRadius: style.borderRadius
      };
    })
  );
  expect(headerActionStyles).toHaveLength(6);
  expect(headerActionStyles[0].backgroundColor).not.toBe(headerActionStyles[1].backgroundColor);
  expect(new Set(headerActionStyles.slice(1).map(style => style.backgroundColor)).size).toBe(1);
  expect(new Set(headerActionStyles.map(style => style.height)).size).toBe(1);
  expect(new Set(headerActionStyles.map(style => style.borderRadius)).size).toBe(1);
  const headerActionTitles = await (await conversationView(page)).locator('.header-action-btn').evaluateAll(buttons =>
    buttons.map(button => button.title)
  );
  expect(headerActionTitles).toEqual(['New AI session', 'New group chat', 'Session history', 'New scheduled task', 'Usage dashboard', 'Settings']);

  const layout = await (await conversationView(page)).evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: window.innerWidth,
    resources: performance.getEntriesByType('resource').map(entry => entry.name)
  }));
  expect(layout.bodyWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
  expect(layout.resources.some(url => url.includes('unpkg.com'))).toBe(false);
  for (const asset of ['bootstrap.js', 'styles.css', 'core.js', 'claude.js', 'codex.js', 'session.js', 'usage.js']) {
    expect(layout.resources.some(url => url.endsWith(asset))).toBe(true);
  }
  expect(layout.resources.some(url => url.endsWith('vendor/xterm.js'))).toBe(false);

  await page.getByTitle('New AI session').click();
  await expect(page.locator('#modal-overlay')).toBeVisible();
  await expectInsideViewport((await conversationView(page)).locator('#tool-modal'), page);
  await page.locator('#modal-overlay').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('#modal-overlay')).toBeHidden();

  await (await conversationView(page)).getByTitle('New scheduled task').click();
  await expect(page.locator('#schedule-modal-overlay')).toBeVisible();
  await expect(page.locator('#schedule-modal-title')).toHaveText('New Scheduled Task');
  await expect(page.locator('.schedule-modal-subtitle')).toContainText('automatically');
  await expectInsideViewport(page.locator('#schedule-modal'), page);
  await expect(page.locator('#schedule-name')).toBeEditable();

  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('lobby-and-schedule.png'), fullPage: true });
});

test('session menu explains and disables unavailable providers', async ({ page }) => {
  let createRequests = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions') createRequests += 1;
  });
  await page.route('**/api/tools', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify([
      { key: 'codex', displayName: 'Codex', installed: false, website: 'https://developers.openai.com/codex' },
      { key: 'claude-code', displayName: 'Claude', installed: false, website: 'https://code.claude.com' }
    ])
  }));
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.getByTitle('New AI session').click();
  await expect((await conversationView(page)).locator('.tool-empty-state')).toContainText('No supported AI CLI is installed');
  const tools = page.locator('.tool-item.unavailable');
  await expect(tools).toHaveCount(2);
  expect(await tools.evaluateAll(items => items.every(item => item.getAttribute('aria-disabled') === 'true'))).toBe(true);
  await expect(tools).toContainText(['Codex', 'Claude']);
  await expect(tools).toContainText(['Not installed', 'Not installed']);
  await expect(tools.first().getByRole('link', { name: 'Install guide' }))
    .toHaveAttribute('href', 'https://developers.openai.com/codex');
  await tools.first().dispatchEvent('click');
  expect(createRequests).toBe(0);
});

test('desktop sidebar identifies and deletes the active structured session', async ({ page }) => {
  test.skip(page.viewportSize().width < 920, 'Desktop split layout only');

  const sessionId = await createNamedSession(page, 'codex', 'A deliberately long desktop session name');
  let deleteCount = 0;

  await page.addInitScript(() => localStorage.setItem('glad-sidebar-width', '300'));
  page.on('request', request => {
    if (request.method() === 'DELETE' && new URL(request.url()).pathname === `/api/sessions/${sessionId}`) {
      deleteCount += 1;
    }
  });
  page.on('dialog', dialog => dialog.accept());

  await page.goto('/', { waitUntil: 'networkidle' });

  const newSessionButton = page.getByTitle('New AI session');
  await expect(newSessionButton).toHaveAttribute('aria-label', 'New AI session');
  await expect(newSessionButton.locator('svg')).toBeVisible();
  const newSessionGeometry = await newSessionButton.evaluate(button => {
    const box = button.getBoundingClientRect();
    const icon = button.querySelector('svg').getBoundingClientRect();
    const sidebar = document.getElementById('lobby-view').getBoundingClientRect();
    const header = document.querySelector('#lobby-view .header').getBoundingClientRect();
    return {
      buttonLeft: box.left,
      buttonRight: box.right,
      buttonWidth: box.width,
      headerLeft: header.left,
      iconWidth: icon.width,
      iconCenterOffset: Math.abs((icon.left + icon.width / 2) - (box.left + box.width / 2)),
      sidebarRight: sidebar.right,
    };
  });
  expect(newSessionGeometry.buttonWidth).toBeGreaterThanOrEqual(34);
  expect(newSessionGeometry.iconWidth).toBeGreaterThan(0);
  expect(newSessionGeometry.iconCenterOffset).toBeLessThan(1);
  expect(newSessionGeometry.buttonLeft).toBeGreaterThanOrEqual(newSessionGeometry.headerLeft);
  expect(newSessionGeometry.buttonRight).toBeLessThanOrEqual(newSessionGeometry.sidebarRight);

  const sessionCard = page.locator(`.session-card[data-session-id="${sessionId}"]`);
  await expect(sessionCard).toHaveCount(1);
  await sessionCard.getByRole('button', { name: 'Connect' }).click();
  await expect((await conversationView(page)).locator('#terminal-view')).toHaveClass(/active/);
  await expect(sessionCard).toHaveClass(/selected/);
  await expect(sessionCard.locator('.active-session-dot')).toBeVisible();
  await expect(sessionCard.locator('.active-session-dot')).toHaveCSS('background-color', 'rgb(52, 199, 89)');
  await sessionCard.getByRole('button', { name: 'Delete session' }).click();
  await expect.poll(() => deleteCount).toBe(1);
  await expect(sessionCard).toHaveCount(0);
  await expect((await conversationView(page)).locator('#detail-empty')).toBeVisible();
  await expectSessionDeleted(page, sessionId);
});

test('legacy tiled workspace opens a draggable focus dialog through its explicit entrypoint', async ({ page }, testInfo) => {
  test.skip(page.viewportSize().width < 920, 'Desktop tiled layout only');

  const existing = await (await page.request.get('/api/sessions')).json();
  for (const session of existing.filter(item => ['Tiled Codex session', 'Tiled Claude session'].includes(item.name))) {
    await page.request.delete(`/api/sessions/${session.id}`);
  }
  const codexId = await createNamedSession(page, 'codex', 'Tiled Codex session');
  const claudeId = await createNamedSession(page, 'claude-code', 'Tiled Claude session');
  await limitVisibleSessions(page, [codexId, claudeId]);
  await page.goto('/', { waitUntil: 'networkidle' });

  const collapse = page.getByRole('button', { name: 'Collapse session list' });
  await expect(collapse).toBeVisible();
  const collapseBox = await collapse.boundingBox();
  const dividerBox = await (await conversationView(page)).locator('#sidebar-resizer').boundingBox();
  expect(collapseBox.height).toBeGreaterThan(collapseBox.width * 2);
  expect(Math.abs(collapseBox.x + collapseBox.width / 2 - dividerBox.x)).toBeLessThanOrEqual(2);
  await page.evaluate(() => toggleTiledMode());

  await expect((await conversationView(page)).locator('body')).toHaveClass(/tile-mode/);
  await expect(page.locator('#lobby-view')).toBeHidden();
  await expect(page.locator('#tile-workspace')).toHaveClass(/active/);
  await expect(page.locator('.tile-session-window').filter({ hasText: 'Tiled Codex session' }).locator('.codex-conversation')).toBeVisible();
  await expect(page.locator('.tile-session-window').filter({ hasText: 'Tiled Claude session' }).locator('.claude-conversation')).toBeVisible();
  const codexHeader = page.locator('.tile-session-window').filter({ hasText: 'Tiled Codex session' }).locator('.tile-session-header');
  await expect(codexHeader.locator('.tile-session-title-row > :first-child')).toHaveClass(/tile-status/);
  const runtimeConfig = await (await page.request.get('/api/config')).json();
  await expect(codexHeader.locator('.tile-session-path')).toHaveAttribute('title', runtimeConfig.defaultWorkingDirectory);
  expect((await codexHeader.boundingBox()).height).toBeLessThanOrEqual(46);

  await (await conversationView(page)).getByRole('button', { name: 'Tile layout' }).click();
  await expect(page.locator('#tile-layout-popover')).toBeVisible();
  const layoutButton = await (await conversationView(page)).getByRole('button', { name: 'Tile layout' }).boundingBox();
  expect(layoutButton.width).toBeGreaterThan(layoutButton.height * 2);
  expect(Math.abs(layoutButton.x + layoutButton.width / 2 - page.viewportSize().width / 2)).toBeLessThanOrEqual(2);
  await page.locator('#tile-columns-range').fill('1');
  await expect(page.locator('#tile-columns-output')).toHaveText('1');
  await expect(page.locator('#tile-grid')).toHaveCSS('grid-template-columns', /.+/);
  await page.screenshot({ path: testInfo.outputPath('tiled-workspace.png'), fullPage: true });

  const codexTile = page.locator('.tile-session-window').filter({ hasText: 'Tiled Codex session' });
  await codexTile.locator('.tile-chat-surface').click({ position: { x: 20, y: 20 } });
  await expect((await conversationView(page)).locator('body')).not.toHaveClass(/tile-focus-open/);
  await codexTile.getByRole('button', { name: 'Connect' }).click();
  await expect((await conversationView(page)).locator('body')).toHaveClass(/tile-focus-open/);
  await expect(page.locator('#tile-focus-backdrop')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Return to tiled view' })).toBeVisible();
  await expect((await conversationView(page)).locator('#terminal-view')).toHaveClass(/active/);
  await expect((await conversationView(page)).locator('#session-title')).toHaveText('Tiled Codex session');
  await page.screenshot({ path: testInfo.outputPath('tiled-focus-dialog.png'), fullPage: true });

  const before = await (await conversationView(page)).locator('#terminal-view').boundingBox();
  const returnButton = await page.getByRole('button', { name: 'Return to tiled view' }).boundingBox();
  expect(before).not.toBeNull();
  expect(Math.abs(returnButton.x - (before.x + 10))).toBeLessThanOrEqual(2);
  await (await conversationView(page)).locator('#nav-bar').hover();
  await page.mouse.down();
  await page.mouse.move(before.x + 90, before.y + 70, { steps: 4 });
  await page.mouse.up();
  const after = await (await conversationView(page)).locator('#terminal-view').boundingBox();
  expect(after).not.toBeNull();
  expect(Math.abs(after.x - before.x) + Math.abs(after.y - before.y)).toBeGreaterThan(10);
  await expectInsideViewport((await conversationView(page)).locator('#terminal-view'), page);

  await page.locator('#tile-focus-backdrop').click({ position: { x: 4, y: 4 } });
  await expect((await conversationView(page)).locator('body')).not.toHaveClass(/tile-focus-open/);
  await expect(page.locator('#tile-workspace')).toHaveClass(/active/);

  await codexTile.getByRole('button', { name: 'Connect' }).click();
  await expect.poll(async () => page.evaluate(() => sessionPollTimer !== null)).toBe(true);
  await (await conversationView(page)).getByTitle('History', { exact: true }).click();
  await expect((await conversationView(page)).locator('#history-view')).toHaveClass(/active/);
  await expect.poll(async () => page.evaluate(() => sessionPollTimer === null)).toBe(true);
  await page.getByRole('button', { name: 'Return to tiled view' }).click();
  await expect((await conversationView(page)).locator('body')).not.toHaveClass(/tile-focus-open/);
  await expect.poll(async () => page.evaluate(() => sessionPollTimer !== null)).toBe(true);

  await page.evaluate(() => toggleTiledMode());
  await expect((await conversationView(page)).locator('body')).not.toHaveClass(/tile-mode/);
  await expect(page.locator('#lobby-view')).toBeVisible();
  await expect((await conversationView(page)).locator('#terminal-view')).toHaveClass(/active/);
  await expect((await conversationView(page)).locator('#session-title')).toHaveText('Tiled Codex session');

  const claudeCard = page.locator(`.session-card[data-session-id="${claudeId}"]`);
  await claudeCard.getByRole('button', { name: 'Connect' }).click();
  await expect((await conversationView(page)).locator('#session-title')).toHaveText('Tiled Claude session');
  await page.evaluate(() => toggleTiledMode());
  await expect((await conversationView(page)).locator('body')).toHaveClass(/tile-mode/);
  await page.setViewportSize({ width: 820, height: 800 });
  await expect(page.locator('body')).not.toHaveClass(/tile-mode/);
  await expect(page.locator('#lobby-view')).toBeVisible();
  await page.locator(`.session-card[data-session-id="${claudeId}"]`).getByRole('button', { name: 'Connect' }).click();
  await expect((await conversationView(page)).locator('#terminal-view')).toBeVisible();
  await expect((await conversationView(page)).locator('#session-title')).toHaveText('Tiled Claude session');

  await page.request.delete(`/api/sessions/${codexId}`);
  await page.request.delete(`/api/sessions/${claudeId}`);
});

test('tiled conversations surface subagents, approvals, and timed inputs', async ({ page }, testInfo) => {
  test.skip(page.viewportSize().width < 920, 'Desktop tiled layout only');
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const subagentId = await createNamedSession(page, 'codex', 'Audit · Subagent running');
  const approvalId = await createNamedSession(page, 'codex', 'Audit · Approval required');
  const timedId = await createNamedSession(page, 'codex', 'Audit · Scheduled input');
  const sendAt = Date.now() + 8 * 60 * 1000;
  const timedResponse = await page.request.post(`/api/sessions/${timedId}/timed-inputs`, {
    data: { text: 'Run the regression suite', sendAt }
  });
  expect(timedResponse.ok()).toBe(true);

  await limitVisibleSessions(page, [subagentId, approvalId, timedId]);
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate(() => toggleTiledMode());
  await expect(page.locator('.tile-session-window')).not.toHaveCount(0);
  await page.evaluate(() => {
    tiledWorkspace.columns = 2;
    tiledWorkspace.rows = 2;
    tiledWorkspace.page = 0;
    renderTileGrid();
  });
  await expect(page.locator('.tile-session-window')).toHaveCount(3);
  await expect.poll(() => page.evaluate(ids => ids.every(id => tiledWorkspace.previewStates.get(id)?.connected), [subagentId, approvalId, timedId])).toBe(true);

  await page.evaluate(({ subagentId, approvalId, timedId, sendAt }) => {
    const now = Date.now();
    Object.assign(tiledWorkspace.previewStates.get(subagentId), {
      connected: true,
      status: 'running',
      state: { status: 'running', threadId: 'root-thread', activeSubagentCount: 1 },
      messages: [
        { id: 'root-start', kind: 'turn-start', threadId: 'root-thread', turnId: 'root-turn', createdAt: now - 3000 },
        { id: 'agent-start', kind: 'turn-start', threadId: 'agent-thread', turnId: 'agent-turn', createdAt: now - 2000 },
        { id: 'agent-task', kind: 'user', threadId: 'agent-thread', turnId: 'agent-turn', text: 'Inspect the authentication flow.', createdAt: now - 1900 },
        { id: 'agent-message', kind: 'assistant', threadId: 'agent-thread', turnId: 'agent-turn', text: 'Reviewing callers and tests…', createdAt: now - 1000 }
      ]
    });
    Object.assign(tiledWorkspace.previewStates.get(approvalId), {
      connected: true,
      status: 'waiting_approval',
      state: { status: 'waiting_approval', threadId: 'approval-thread', pendingPermissionCount: 1 },
      permissions: [{ id: 'tile-approval', status: 'pending', title: 'Run tests', reason: 'Allow npm test to run?' }],
      messages: [{
        id: 'approval-tool', providerId: 'tile-approval', kind: 'tool', name: 'CodexBash',
        command: 'npm test', toolStatus: 'running', turnId: 'approval-turn', createdAt: now
      }]
    });
    Object.assign(tiledWorkspace.previewStates.get(timedId), {
      timedInputsLoaded: true,
      timedInputsLoadedAt: now,
      timedInputs: [{ id: 'tile-timer', text: 'Run the regression suite', sendAt, status: 'pending' }]
    });
    renderTileGrid();
  }, { subagentId, approvalId, timedId, sendAt });

  const subagentTile = page.locator(`.tile-session-window[data-session-id="${subagentId}"]`);
  const approvalTile = page.locator(`.tile-session-window[data-session-id="${approvalId}"]`);
  const timedTile = page.locator(`.tile-session-window[data-session-id="${timedId}"]`);
  await expect(subagentTile.locator('.codex-subagent-group')).toContainText('Subagent working');
  await expect(subagentTile.locator('.tile-status')).toHaveText('Running');
  await expect(approvalTile.locator('[data-codex-permission-id="tile-approval"]')).toHaveCount(1);
  await expect(approvalTile.locator('.tile-status')).toHaveText('Waiting');
  await expect(timedTile.locator('.tile-timed-tags .timed-tag')).toContainText(/\d+:/);
  const previewApproval = approvalTile.locator('.tile-chat-surface .claude-permission-actions button').first();
  await expect(previewApproval).toBeDisabled();
  await expect(previewApproval).toHaveAttribute('tabindex', '-1');
  await expect(previewApproval).not.toHaveAttribute('onclick');
  await page.screenshot({ path: testInfo.outputPath('tiled-advanced-states.png'), fullPage: true });

  await approvalTile.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('#tile-workspace')).toHaveAttribute('inert', '');
  await expect(page.locator('#tile-workspace')).toHaveAttribute('aria-hidden', 'true');
  await (await conversationView(page)).waitForFunction(() => activeSessionHydrated === true);
  await (await conversationView(page)).evaluate(subagentId => {
    codexState = { ...codexState, status: 'waiting_approval', pendingPermissionCount: 1, threadId: 'approval-thread' };
    codexPendingPermissions = [{ id: 'tile-approval', status: 'pending', title: 'Run tests', reason: 'Allow npm test to run?' }];
    codexMessages = [{
      id: 'approval-tool', providerId: 'tile-approval', kind: 'tool', name: 'CodexBash',
      command: 'npm test', toolStatus: 'running', turnId: 'approval-turn', createdAt: Date.now()
    }, {
      id: 'focused-content', kind: 'assistant', text: 'Content loaded while this session is focused.',
      threadId: 'approval-thread', turnId: 'approval-turn', createdAt: Date.now() + 1
    }];
    applyTileEvent(subagentId, {
      type: 'message',
      message: {
        id: 'background-update', kind: 'assistant', text: 'Background subagent update retained.',
        threadId: 'agent-thread', turnId: 'agent-turn', createdAt: Date.now() + 2
      }
    });
    commitCodexChatRender();
    renderCodexStateBar();
  }, subagentId);
  await (await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' }).click();
  await expect(page.locator('#codex-chat-container [data-codex-permission-id="tile-approval"]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('tiled-approval-dialog.png'), fullPage: true });
  await page.locator('#tile-focus-backdrop').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('#tile-workspace')).not.toHaveAttribute('inert');
  await expect(page.locator('#tile-workspace')).not.toHaveAttribute('aria-hidden');
  await expect(approvalTile).toContainText('Content loaded while this session is focused.');
  await expect(subagentTile).toContainText('Background subagent update retained.');
  await expect(timedTile.locator('.tile-timed-tags .timed-tag')).toBeVisible();
  await page.evaluate(approvalId => {
    const preview = tiledWorkspace.previewStates.get(approvalId);
    preview.connected = false;
    scheduleTileConversationRender(approvalId);
  }, approvalId);
  await expect(approvalTile).toContainText('Content loaded while this session is focused.');
  await expect(approvalTile.locator('.tile-loading-state')).toHaveCount(0);
  const retainedView = await page.evaluate(async approvalId => {
    const preview = tiledWorkspace.previewStates.get(approvalId);
    preview.messages.push(...Array.from({ length: 36 }, (_, index) => ({
      id: `retained-${index}`, kind: 'assistant', threadId: 'approval-thread', turnId: `retained-turn-${index}`,
      text: `Retained message ${index + 1}: enough content to keep a stable reading position.`, createdAt: Date.now() + index
    })));
    renderTileConversation(approvalId);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const surface = document.querySelector(`.tile-session-window[data-session-id="${approvalId}"] .tile-chat-surface`);
    surface.scrollTop = Math.min(180, Math.max(0, surface.scrollHeight - surface.clientHeight - 80));
    const details = surface.querySelector('details');
    if (details) details.open = true;
    const before = surface.scrollTop;
    applyTileEvent(approvalId, { type: 'status', status: 'running' });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      before,
      after: surface.scrollTop,
      scrollable: surface.scrollHeight > surface.clientHeight,
      detailStillOpen: details ? surface.querySelector('details')?.open === true : true
    };
  }, approvalId);
  expect(retainedView.scrollable).toBe(true);
  expect(Math.abs(retainedView.after - retainedView.before)).toBeLessThanOrEqual(2);
  expect(retainedView.detailStillOpen).toBe(true);

  await timedTile.getByRole('button', { name: 'Connect' }).click();
  await expect((await conversationView(page)).locator('#timed-tag-rail .timed-tag')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('tiled-timed-dialog.png'), fullPage: true });
  await page.locator('#tile-focus-backdrop').click({ position: { x: 4, y: 4 } });
  await expect(approvalTile).toContainText('Content loaded while this session is focused.');
  await expect(subagentTile).toContainText('Background subagent update retained.');

  await subagentTile.getByRole('button', { name: 'Connect' }).click();
  await (await conversationView(page)).evaluate(() => {
    activeSessionHydrated = false;
    returnToTiles();
  });
  await expect(subagentTile).toContainText('Background subagent update retained.');
  await expect(approvalTile).toContainText('Content loaded while this session is focused.');
  expect(pageErrors).toEqual([]);

  for (const id of [subagentId, approvalId, timedId]) await page.request.delete(`/api/sessions/${id}`);
});

test('touch lobby deletes a structured session', async ({ page }) => {
  test.skip(page.viewportSize().width >= 920, 'Compact touch layouts only');

  const sessionId = await createNamedSession(page, 'codex', 'Touch deletion regression');
  page.on('dialog', dialog => dialog.accept());
  await page.goto('/', { waitUntil: 'networkidle' });

  const sessionCard = page.locator(`.session-card[data-session-id="${sessionId}"]`);
  await sessionCard.getByRole('button', { name: 'Delete session' }).tap();
  await expect(sessionCard).toHaveCount(0);
  await expectSessionDeleted(page, sessionId);
});

test('split sidebar divider stays fixed while the saved width is restored', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.addInitScript(() => {
    localStorage.setItem('glad-sidebar-width', '430');
    window.__sidebarLoadPositions = [];
    document.addEventListener('DOMContentLoaded', () => {
      window.__sidebarLoadPositions.push(document.getElementById('sidebar-resizer').getBoundingClientRect().left);
      requestAnimationFrame(() => {
        window.__sidebarLoadPositions.push(document.getElementById('sidebar-resizer').getBoundingClientRect().left);
      });
    }, { once: true });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await expect.poll(async () => page.evaluate(() => window.__sidebarLoadPositions.length)).toBe(2);
  const positions = await page.evaluate(() => window.__sidebarLoadPositions);

  expect(positions[0]).toBeGreaterThanOrEqual(429);
  expect(Math.abs(positions[1] - positions[0])).toBeLessThanOrEqual(1);
});

test('structured execution disables send until the provider returns to idle', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  const sendButton = (await conversationView(page)).locator('#send-btn');

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'claude-code';
    claudeStatus = 'idle';
    claudeState = { ...claudeState, status: 'idle', canAbort: false };
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
    window.__composerMessages = [];
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: message => window.__composerMessages.push(JSON.parse(message)) };
    handleComposerSocketOpen();
    document.getElementById('cmd-input').value = 'Run once';
    performSend();
  });

  await expect(sendButton).toBeDisabled();
  await expect(sendButton).toHaveAttribute('aria-label', 'Send disabled while awaiting confirmation');
  expect(await (await conversationView(page)).evaluate(() => window.__composerMessages.length)).toBe(1);
  await (await conversationView(page)).evaluate(() => applyClaudeState({ model: claudeState.model }));
  await expect(sendButton).toBeDisabled();

  await (await conversationView(page)).evaluate(() => applyClaudeState({ status: 'thinking', canAbort: true }, { providerStateReceived: true }));
  await expect(sendButton).toBeDisabled();
  await (await conversationView(page)).evaluate(() => handleComposerSendResult({
    type: 'send-result', accepted: true,
    clientMessageId: window.__composerMessages[0].clientMessageId
  }));
  await expect(sendButton).toBeDisabled();
  await (await conversationView(page)).evaluate(() => applyClaudeState({ status: 'idle', canAbort: false }, { providerStateReceived: true }));
  await expect(sendButton).toBeEnabled();

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    setClaudeModeEnabled(false);
    applyCodexState({ status: 'running', aborting: false, resuming: false }, { providerStateReceived: true });
  });
  await expect(sendButton).toBeDisabled();
  await (await conversationView(page)).evaluate(() => applyCodexState({ status: 'waiting_approval' }, { providerStateReceived: true }));
  await expect(sendButton).toBeDisabled();
  await (await conversationView(page)).evaluate(() => applyCodexState({ status: 'idle', aborting: false, resuming: false }, { providerStateReceived: true }));
  await expect(sendButton).toBeEnabled();
});

test('light theme keeps dialogs, subview navigation, and file chips readable', async ({ page }) => {
  await page.route('**/api/tools', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify([{ key: 'codex', displayName: 'Codex', version: '0.149.0', installed: true }])
  }));
  await page.route('**/api/usage/sources*', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ sources: [{ id: 'codex', label: 'Codex', badge: 'CX' }] })
  }));
  await page.goto('/', { waitUntil: 'networkidle' });
  await (await conversationView(page)).evaluate(() => setGladTheme('light'));

  await page.getByTitle('New AI session').click();
  await expect((await conversationView(page)).getByRole('button', { name: 'Close' })).toBeVisible();
  await expect(page.locator('.tool-item')).toContainText('Codex');
  const toolColors = await page.locator('.tool-item').evaluate(element => ({
    background: getComputedStyle(element).backgroundColor,
    color: getComputedStyle(element).color,
    iconBackground: getComputedStyle(element.querySelector('.tool-icon')).backgroundColor
  }));
  expect(toolColors).toEqual({ background: 'rgb(247, 249, 251)', color: 'rgb(23, 32, 51)', iconBackground: 'rgb(220, 238, 255)' });
  await (await conversationView(page)).getByRole('button', { name: 'Close' }).click();

  await page.getByTitle('Usage dashboard').click();
  await expect(page.locator('.usage-source-copy strong')).toHaveText('Codex');
  await expect(page.locator('.usage-source-copy strong')).toHaveCSS('color', 'rgb(23, 32, 51)');
  await page.locator('#usage-source-overlay').click({ position: { x: 5, y: 5 } });

  await (await conversationView(page)).evaluate(() => {
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('git-view').classList.add('active');
  });
  await expect((await conversationView(page)).locator('#git-view .subview-nav')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect((await conversationView(page)).locator('#git-view .subview-nav-title')).toHaveCSS('color', 'rgb(23, 32, 51)');

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    selectedFileAttachments = [{ id: 'file-preview', name: 'notes.txt', sessionId: 'preview', size: 10 }];
    renderComposerAttachments();
  });
  await expect((await conversationView(page)).locator('.attachment-chip.file')).toHaveCSS('color', 'rgb(52, 64, 84)');
  await expect((await conversationView(page)).locator('.attachment-chip.file')).toHaveCSS('background-color', 'rgb(242, 244, 247)');
  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'demo';
    setClaudeModeEnabled(false);
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: value => { window.__terminalFileSent = JSON.parse(value); } };
  });
  await (await conversationView(page)).locator('#cmd-input').fill('Inspect this file');
  await (await conversationView(page)).locator('#send-btn').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__terminalFileSent)).toEqual({
    type: 'file-input', text: 'Inspect this file', fileAttachmentIds: ['file-preview']
  });
});

test('git change cards use readable surfaces in light and dark themes', async ({ page }) => {
  await page.route('**/api/sessions/theme-git/git-status', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ success: true, files: [
      { path: 'src/theme.js', status: ' M' },
      { path: 'src/new-file.js', status: '??' },
      { path: 'src/old-file.js', status: ' D' }
    ] })
  }));
  await page.route('**/api/sessions/theme-git/git-diff-numstat**', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ success: true, stdout: '3\t1\tsrc/theme.js' })
  }));
  await page.goto('/', { waitUntil: 'networkidle' });
  await (await conversationView(page)).evaluate(async () => {
    activeSessionId = 'theme-git';
    window.activeSessionId = 'theme-git';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('git-view').classList.add('active');
    setGladTheme('light');
    await loadGitStatus();
  });

  const firstCard = (await conversationView(page)).locator('.git-change-card').first();
  await expect(firstCard).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(firstCard.locator('.git-change-header')).toHaveCSS('color', 'rgb(23, 32, 51)');
  await expect((await conversationView(page)).locator('.git-status-badge.modified')).toHaveCSS('color', 'rgb(154, 103, 0)');

  await (await conversationView(page)).evaluate(() => setGladTheme('dark'));
  await expect(firstCard).toHaveCSS('background-color', 'rgb(28, 28, 30)');
  await expect(firstCard.locator('.git-change-header')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect((await conversationView(page)).locator('#git-view .subview-nav')).toHaveCSS('background-color', 'rgb(18, 18, 18)');
});

test('dark theme keeps modal rows and attachment chips readable', async ({ page }) => {
  await page.route('**/api/tools', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify([{ key: 'codex', displayName: 'Codex', version: '0.149.0', installed: true }])
  }));
  await page.route('**/api/usage/sources*', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ sources: [{ id: 'codex', label: 'Codex', badge: 'CX' }] })
  }));
  await page.goto('/', { waitUntil: 'networkidle' });
  await (await conversationView(page)).evaluate(() => setGladTheme('dark'));

  await page.getByTitle('New AI session').click();
  await expect(page.locator('.tool-item')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect((await conversationView(page)).locator('.tool-icon')).toHaveCSS('background-color', 'rgb(51, 51, 51)');
  await (await conversationView(page)).getByRole('button', { name: 'Close' }).click();

  await page.getByTitle('Usage dashboard').click();
  await expect(page.locator('.usage-source-copy strong')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await page.locator('#usage-source-overlay').click({ position: { x: 5, y: 5 } });

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    selectedFileAttachments = [{ id: 'dark-file', name: 'archive.zip', sessionId: 'preview', size: 10 }];
    renderComposerAttachments();
  });
  await expect((await conversationView(page)).locator('.attachment-chip.file')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect((await conversationView(page)).locator('.attachment-chip.file')).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.08)');
});

test('usage dashboard selects week or month and renders model summaries with daily charts', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.route('**/api/usage/sources*', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      sources: [
        { id: 'codex', label: 'Codex', badge: 'CX' },
        { id: 'claude', label: 'Claude', badge: 'CL' }
      ],
      generatedAt: '2026-08-26T10:00:00.000Z',
      timezone: 'Asia/Shanghai'
    })
  }));
  await page.route('**/api/usage/report*', route => {
    const url = new URL(route.request().url());
    const scope = url.searchParams.get('scope') || 'weekly';
    const availablePeriods = scope === 'weekly' ? ['2026-08-24', '2026-08-17'] : ['2026-08', '2026-07'];
    const selectedPeriod = url.searchParams.get('period') || availablePeriods[0];
	const source = url.searchParams.get('source') || 'codex';
	const models = source === 'claude' ? [
	  { modelName: 'claude-opus-5', uncachedInputTokens: 1234, cachedInputTokens: 98765, outputTokens: 456, totalTokens: 100455, estimatedCostUSD: 2.3456 }
	] : [
	  { modelName: 'gpt-6-astra', uncachedInputTokens: 123456, cachedInputTokens: 9876543, outputTokens: 45678, totalTokens: 10045677, estimatedCostUSD: 8.7654 },
	  { modelName: 'deepseek-v4-pro', uncachedInputTokens: 4000, cachedInputTokens: 0, outputTokens: 200, totalTokens: 4200, estimatedCostUSD: null }
	];
	const estimatedCostUSD = models.reduce((sum, model) => sum + Number(model.estimatedCostUSD || 0), 0);
	const totalTokens = models.reduce((sum, model) => sum + model.totalTokens, 0);
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
		 source: { id: source, label: source === 'claude' ? 'Claude' : 'Codex', badge: source === 'claude' ? 'CL' : 'CX' },
        scope,
        availablePeriods,
        selectedPeriod,
        summary: {
          models,
		  totals: { uncachedInputTokens: 127456, cachedInputTokens: 9876543, outputTokens: 45878, totalTokens, estimatedCostUSD }
		},
		days: [
		  { period: '2026-08-25', models, totals: { totalTokens, estimatedCostUSD } },
		  { period: '2026-08-26', models: [models[0]], totals: { totalTokens: models[0].totalTokens, estimatedCostUSD: models[0].estimatedCostUSD } }
		],
        generatedAt: '2026-08-26T10:00:00.000Z',
        timezone: 'Asia/Shanghai',
		engine: { name: 'ccusage', version: '20.0.26', pricingMode: 'embedded' },
		cost: { basis: `ccusage estimate for ${source}`, note: 'Estimate only.' }
      })
    });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  await page.getByTitle('Usage dashboard').click();
  await expect(page.locator('#usage-source-overlay')).toBeVisible();
  await expectInsideViewport(page.locator('#usage-source-modal'), page);
  await (await conversationView(page)).getByRole('button', { name: /Codex/ }).click();

  await expect(page.locator('#usage-view')).toHaveClass(/active/);
  await expect(page.locator('#usage-source-title')).toHaveText('Codex Usage');
  await expect(page.locator('#usage-scope-weekly')).toHaveClass(/active/);
  await expect(page.locator('#usage-period-select')).toHaveValue('2026-08-24');
  await expect(page.locator('#usage-summary')).toContainText('All-model tokens');
	await expect(page.locator('#usage-summary')).toContainText('Estimated cost');
	await expect(page.locator('#usage-model-summary')).toContainText('gpt-6-astra');
  await expect(page.locator('#usage-model-summary')).toContainText('deepseek-v4-pro');
  await expect(page.locator('#usage-model-summary')).toContainText('All models');
  await expect(page.locator('#usage-model-summary tbody tr').filter({ hasText: 'deepseek-v4-pro' })).toContainText('Unknown');
  await expect(page.locator('#usage-token-chart .usage-chart-row')).toHaveCount(2);
  await expect(page.locator('#usage-token-legend')).toContainText('deepseek-v4-pro');
  await expect(page.locator('#usage-cost-chart .usage-chart-row')).toHaveCount(2);
  await expect(page.locator('#usage-cost-legend')).not.toContainText('deepseek-v4-pro');
  await expect(page.locator('#usage-daily-table')).toContainText('2026-08-26');
	await expect(page.locator('#usage-engine-note')).toContainText('ccusage 20.0.26');
  await expect(page.locator('#usage-engine-note')).toContainText('offline pricing');
  await expectInsideViewport(page.locator('.usage-summary-card').first(), page);

  await page.locator('#usage-period-select').selectOption('2026-08-17');
  await expect(page.locator('#usage-period-select')).toHaveValue('2026-08-17');
  await (await conversationView(page)).getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page.locator('#usage-scope-monthly')).toHaveClass(/active/);
  await expect(page.locator('#usage-period-select')).toHaveValue('2026-08');

	await page.evaluate(() => showLobby());
	await page.getByTitle('Usage dashboard').click();
	await (await conversationView(page)).getByRole('button', { name: /Claude/ }).click();
	await expect(page.locator('#usage-source-title')).toHaveText('Claude Usage');
	await expect(page.locator('#usage-summary')).toContainText('Estimated cost');
	await expect(page.locator('#usage-model-summary')).toContainText('claude-opus-5');
	await expect(page.locator('#usage-model-summary')).toContainText('$2.35');

  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('usage-dashboard.png'), fullPage: true });
});

test('approval bubble expands and jumps to its pending request', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(async () => {
    activeToolKey = 'codex';
    codexState = {
      ...codexState,
      status: 'waiting_approval',
      pendingPermissionCount: 1,
      threadId: 'root-thread'
    };
    codexPendingPermissions = [{
      id: 'approval-command-1',
      status: 'pending',
      title: 'Run command',
      reason: 'Allow this command to run?'
    }];
    codexMessages = [{
      id: 'tool-approval',
      providerId: 'approval-command-1',
      kind: 'tool',
      name: 'CodexBash',
      command: 'npm test',
      toolStatus: 'running',
      turnId: 'turn-1',
      hasDetail: true,
      detailRevision: 1,
      createdAt: Date.now()
    }, ...Array.from({ length: 24 }, (_, index) => ({
      id: `message-${index}`,
      kind: 'assistant',
      text: `Completed follow-up item ${index + 1}.\n\nAdditional output keeps the pending request above the current scroll position.`,
      createdAt: Date.now() + index + 1
    }))];

    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    installCodexLazyDetailHandler();
    activeSessionHydrated = true;
    currentSocket = {
      readyState: 1,
      send: value => {
        const request = JSON.parse(value);
        if (request.type !== 'codex-detail-request') return;
        setTimeout(() => applyCodexDetailResponse({
          requestId: request.requestId,
          detail: { messages: [{
            id: 'tool-approval', providerId: 'approval-command-1', kind: 'tool',
            name: 'CodexBash', command: 'npm test', result: 'Approval detail loaded',
            toolStatus: 'running', turnId: 'turn-1', createdAt: 1
          }] }
        }), 0);
      }
    };
    commitCodexChatRender();
    renderCodexStateBar();
    const chat = document.getElementById('codex-chat-container');
    chat.scrollTop = chat.scrollHeight;
  });

  const target = (await conversationView(page)).locator('[data-codex-permission-id="approval-command-1"]');
  await expect(target).toHaveCount(1);
  await expect(target).not.toBeVisible();
  const approvalJump = (await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' });
  await expect(approvalJump.locator('xpath=..')).toHaveAttribute('id', 'session-attention-rail');
  const stripBox = await (await conversationView(page)).locator('#session-status-strip').boundingBox();
  const chatBox = await (await conversationView(page)).locator('#codex-chat-container').boundingBox();
  expect(stripBox).not.toBeNull();
  expect(chatBox).not.toBeNull();
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(chatBox.y + 1);
  await approvalJump.click();

  await expect(target).toBeVisible();
  await expect(target).toHaveClass(/codex-approval-focus/);
  await expect.poll(() => target.evaluate(element => {
    const parents = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') parents.push(parent.open);
    }
    return parents.length > 0 && parents.every(Boolean);
  })).toBe(true);
  await expect((await conversationView(page)).locator('.codex-work-group').first()).toContainText('Approval detail loaded');
  await expect(target).toBeInViewport();
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('approval-jump.png'), fullPage: true });
});

test('standalone Codex approval is collapsed and stays with its owning turn', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    const now = Date.now();
    activeToolKey = 'codex';
    codexState = {
      ...codexState,
      status: 'waiting_approval',
      pendingPermissionCount: 1,
      threadId: 'root-thread'
    };
    codexMessages = [
      { id: 'owner-user', kind: 'user', text: 'Install the plugin?', threadId: 'root-thread', turnId: 'owner-turn', createdAt: now },
      { id: 'owner-reply', kind: 'assistant', text: 'This belongs after the approval.', threadId: 'root-thread', turnId: 'owner-turn', createdAt: now + 100 },
      { id: 'later-user', kind: 'user', text: 'A later turn', threadId: 'root-thread', turnId: 'later-turn', createdAt: now + 200 }
    ];
    codexPendingPermissions = [{
      id: 'plugin-approval',
      status: 'pending',
      title: 'codex_apps',
      reason: 'Install GitHub plugin?',
      threadId: 'root-thread',
      turnId: 'owner-turn',
      createdAt: now + 50
    }];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    commitCodexChatRender();
  });

  const approval = (await conversationView(page)).locator('[data-codex-permission-id="plugin-approval"]');
  await expect(approval).toHaveCount(1);
  await expect(approval).not.toHaveAttribute('open', '');
  await expect(approval.locator('.claude-tool-body')).not.toBeVisible();
  expect(await (await conversationView(page)).evaluate(() => {
    const owner = document.querySelector('[data-codex-key="message-owner-user"]');
    const approval = document.querySelector('[data-codex-permission-id="plugin-approval"]');
    const reply = document.querySelector('[data-codex-key="message-owner-reply"]');
    return Boolean(owner.compareDocumentPosition(approval) & Node.DOCUMENT_POSITION_FOLLOWING)
      && Boolean(approval.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);

  await approval.locator('summary').click();
  await expect(approval).toHaveAttribute('open', '');
  await expect(approval.locator('.claude-tool-body')).toBeVisible();

  await (await conversationView(page)).evaluate(() => {
    codexMessages.push({
      id: 'later-reply', kind: 'assistant', text: 'Another update',
      threadId: 'root-thread', turnId: 'later-turn', createdAt: Date.now() + 500
    });
    commitCodexChatRender();
  });
  await expect(approval).toHaveAttribute('open', '');
});

test('live approval attention works in normal, tiled monitor, and tiled focus views', async ({ page }) => {
  test.setTimeout(60000);
  const normalId = await createNamedSession(page, 'codex', 'Approval · Normal');
  const monitorId = await createNamedSession(page, 'codex', 'Approval · Monitor');
  const focusedId = await createNamedSession(page, 'codex', 'Approval · Focused');
  await limitVisibleSessions(page, [normalId, monitorId, focusedId]);
  await page.goto('/', { waitUntil: 'networkidle' });

  await page.locator(`.session-card[data-session-id="${normalId}"]`).getByRole('button', { name: 'Connect' }).click();
  await (await conversationView(page)).locator('#cmd-input').fill('__GLAD_E2E_APPROVAL__ normal');
  await (await conversationView(page)).locator('#send-btn').click();
  const normalJump = (await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' });
  await expect(normalJump).toBeVisible();
  await normalJump.click();
  await expect((await conversationView(page)).locator('#codex-chat-container [data-codex-permission-id]')).toBeVisible();
  await (await conversationView(page)).locator('#codex-chat-container').getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(normalJump).toHaveCount(0);
  await expect((await conversationView(page)).locator('#send-btn')).toBeEnabled();
  await page.request.delete(`/api/sessions/${normalId}`);
  await page.evaluate(() => showLobby());
  if (page.viewportSize().width < 920) {
    await page.request.delete(`/api/sessions/${monitorId}`);
    await page.request.delete(`/api/sessions/${focusedId}`);
    return;
  }

  await page.evaluate(() => toggleTiledMode());
  await expect.poll(() => page.evaluate(ids => ids.every(id => tiledWorkspace.previewStates.get(id)?.connected), [monitorId, focusedId])).toBe(true);
  await page.evaluate(sessionId => {
    tiledWorkspace.previewSockets.get(sessionId).send(JSON.stringify({
      type: 'codex-input', clientMessageId: `approval-monitor-${Date.now()}`,
      text: '__GLAD_E2E_APPROVAL__ monitor', attachmentIds: [], skills: []
    }));
  }, monitorId);
  const monitorTile = page.locator(`.tile-session-window[data-session-id="${monitorId}"]`);
  await expect(monitorTile.locator('.tile-status')).toHaveText('Waiting');
  const monitorAlert = monitorTile.getByRole('button', { name: /Open 1 pending approval/ });
  await expect(monitorAlert).toBeVisible();
  await monitorAlert.click();
  await expect((await conversationView(page)).locator('body')).toHaveClass(/tile-focus-open/);
  await expect((await conversationView(page)).locator('#session-title')).toHaveText('Approval · Monitor');
  const monitorTarget = (await conversationView(page)).locator('#codex-chat-container [data-codex-permission-id]');
  await expect(monitorTarget).toBeVisible();
  await expect(monitorTarget).toHaveClass(/codex-approval-focus/);
  await monitorTarget.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect((await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Return to tiled view' }).click();
  await expect(monitorTile.locator('.tile-approval-alert')).toHaveCount(0);
  await expect(monitorTile.locator('.tile-status')).toHaveText('Idle');

  const focusedTile = page.locator(`.tile-session-window[data-session-id="${focusedId}"]`);
  await focusedTile.getByRole('button', { name: 'Connect' }).click();
  await (await conversationView(page)).waitForFunction(() => activeSessionHydrated === true);
  await (await conversationView(page)).locator('#cmd-input').fill('__GLAD_E2E_APPROVAL__ focused');
  await (await conversationView(page)).locator('#send-btn').click();
  const focusedJump = (await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' });
  await expect(focusedJump).toBeVisible();
  await focusedJump.click();
  await expect((await conversationView(page)).locator('#codex-chat-container [data-codex-permission-id]')).toBeVisible();
  await (await conversationView(page)).locator('#codex-chat-container').getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(focusedJump).toHaveCount(0);
  await page.getByRole('button', { name: 'Return to tiled view' }).click();
  await expect(focusedTile.locator('.tile-approval-alert')).toHaveCount(0);

  await page.request.delete(`/api/sessions/${monitorId}`);
  await page.request.delete(`/api/sessions/${focusedId}`);
});

test('approval-only events from older servers refresh counts and clear the attention rail', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState({ status: 'running', pendingPermissionCount: 0 });
    applyCodexEvent({ type: 'permission-request', request: { id: 'first', status: 'pending', title: 'First approval' } });
    applyCodexEvent({ type: 'permission-request', request: { id: 'second', status: 'pending', title: 'Second approval' } });
  });
  const jump = (await conversationView(page)).getByRole('button', { name: 'Jump to pending approval' });
  await expect(jump).toContainText('2 approvals');
  await (await conversationView(page)).evaluate(() => applyCodexEvent({
    type: 'permission-updated', request: { id: 'first', status: 'approved', title: 'First approval' }
  }));
  await expect(jump).toContainText('1 approval');
  await jump.click();
  await expect((await conversationView(page)).locator('#codex-chat-container [data-codex-permission-id="second"]')).toBeInViewport();
  await (await conversationView(page)).evaluate(() => applyCodexEvent({
    type: 'permission-updated', request: { id: 'second', status: 'denied', title: 'Second approval' }
  }));
  await expect(jump).toHaveCount(0);
  await expect((await conversationView(page)).locator('#session-status-strip')).toBeHidden();
});

test('scheduled sends stack below session attention', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  const sessionId = await createNamedSession(page, 'codex', 'Scheduled send layout');
  const now = Date.now();
  for (const [index, minutes] of [5, 10].entries()) {
    const response = await page.request.post(`/api/sessions/${sessionId}/timed-inputs`, {
      data: { text: `Scheduled message ${index + 1}`, sendAt: now + minutes * 60 * 1000 }
    });
    expect(response.ok()).toBe(true);
  }

  await (await conversationView(page)).evaluate(async id => {
    activeSessionId = id;
    window.activeSessionId = id;
    activeToolKey = 'codex';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    renderSessionAttention([
      '<button type="button" class="session-attention-pill approval">1 approval</button>',
      '<button type="button" class="session-attention-pill subagent">1 subagent running</button>'
    ]);
    await loadTimedInputs();
  }, sessionId);

  const tags = (await conversationView(page)).locator('#timed-tag-rail .timed-tag');
  await expect(tags).toHaveCount(2);
  await expect(tags.first()).toBeVisible();
  const geometry = await (await conversationView(page)).evaluate(() => {
    const strip = document.getElementById('session-status-strip').getBoundingClientRect();
    const tagBoxes = Array.from(document.querySelectorAll('#timed-tag-rail .timed-tag'))
      .map(tag => tag.getBoundingClientRect());
    return {
      stripBottom: strip.bottom,
      firstTop: tagBoxes[0].top,
      firstBottom: tagBoxes[0].bottom,
      secondTop: tagBoxes[1].top, secondLeft: tagBoxes[1].left, firstRight: tagBoxes[0].right,
      composerTop: document.getElementById('terminal-controls').getBoundingClientRect().top,
      composerBottom: document.getElementById('terminal-controls').getBoundingClientRect().bottom,
      chatBottom: document.getElementById('codex-chat-container').getBoundingClientRect().bottom
    };
  });
  expect(geometry.firstTop).toBeGreaterThanOrEqual(geometry.stripBottom);
  expect(geometry.secondTop).toBeCloseTo(geometry.firstTop, 0);
  expect(geometry.secondLeft).toBeGreaterThan(geometry.firstRight);
  expect(geometry.firstTop).toBeGreaterThanOrEqual(geometry.composerTop);
  expect(geometry.firstBottom).toBeLessThanOrEqual(geometry.composerBottom + 1);
  expect(geometry.chatBottom).toBeLessThanOrEqual(geometry.composerTop + 1);

  await tags.first().click();
  await expect((await conversationView(page)).locator('#timed-send-panel')).toHaveClass(/active/);
  await expect((await conversationView(page)).locator('#cmd-input')).toHaveValue('Scheduled message 1');
  await expectInsideViewport(tags.first(), page);
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('scheduled-sends.png'), fullPage: true });

  const deleted = await page.request.delete(`/api/sessions/${sessionId}`);
  expect(deleted.ok()).toBe(true);
});

test('Codex lazily loads folded tool and subagent details', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'lazy-codex';
    activeToolKey = 'codex';
    codexState = { ...codexState, threadId: 'root-thread' };
    codexMessages = [
      { id: 'root-start', kind: 'turn-start', threadId: 'root-thread', turnId: 'root-turn', createdAt: 1 },
      { id: 'tool-lazy', providerId: 'tool-provider', kind: 'tool', threadId: 'root-thread',
        turnId: 'root-turn', name: 'CodexBash', command: 'npm test', toolStatus: 'completed',
        hasDetail: true, detailRevision: 2, createdAt: 2 },
      { id: 'agent-start', kind: 'turn-start', threadId: 'agent-thread', turnId: 'agent-turn', createdAt: 3 },
      { id: 'agent-message', kind: 'assistant', threadId: 'agent-thread', turnId: 'agent-turn',
        hasDetail: true, detailRevision: 4, createdAt: 4 },
      { id: 'agent-end', kind: 'turn-end', threadId: 'agent-thread', turnId: 'agent-turn',
        status: 'completed', createdAt: 5 }
    ];
    codexPendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    installCodexLazyDetailHandler();
    window.__codexDetailRequests = [];
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: value => window.__codexDetailRequests.push(JSON.parse(value)) };
    commitCodexChatRender();
  });

  const toolGroup = (await conversationView(page)).locator('.codex-work-group:not(.codex-subagent-group)').first();
  await toolGroup.locator(':scope > summary').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexDetailRequests.length)).toBe(1);
  await (await conversationView(page)).evaluate(async () => {
    const request = window.__codexDetailRequests[0];
    applyCodexDetailResponse({
      type: 'codex-detail-response',
      requestId: request.requestId,
      detail: { messages: [{
        id: 'tool-lazy', providerId: 'tool-provider', kind: 'tool', threadId: 'root-thread',
        turnId: 'root-turn', name: 'CodexBash', command: 'npm test', result: '50 tests passed',
        input: { command: 'npm test' }, toolStatus: 'completed', hasDetail: true,
        detailLoaded: true, detailRevision: 2, createdAt: 2
      }] }
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(toolGroup).toHaveAttribute('open', '');
  await expect(toolGroup).toContainText('50 tests passed');

  await (await conversationView(page)).evaluate(() => applyCodexEvent({
    type: 'message-updated',
    message: {
      id: 'tool-lazy', providerId: 'tool-provider', kind: 'tool', threadId: 'root-thread',
      turnId: 'root-turn', name: 'CodexBash', command: 'npm test', toolStatus: 'running',
      hasDetail: true, detailRevision: 6, createdAt: 2, updatedAt: 6
    }
  }));
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexDetailRequests.length)).toBe(2);
  await (await conversationView(page)).evaluate(async () => {
    const request = window.__codexDetailRequests[1];
    applyCodexDetailResponse({
      requestId: request.requestId,
      detail: { messages: [{
        id: 'tool-lazy', providerId: 'tool-provider', kind: 'tool', threadId: 'root-thread',
        turnId: 'root-turn', name: 'CodexBash', command: 'npm test', result: '51 tests passed',
        input: { command: 'npm test' }, toolStatus: 'running', createdAt: 2, updatedAt: 6
      }] }
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(toolGroup).toContainText('51 tests passed');

  const subagentGroup = (await conversationView(page)).locator('.codex-subagent-group').first();
  await subagentGroup.locator(':scope > summary').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexDetailRequests.length)).toBe(3);
  await (await conversationView(page)).evaluate(async () => {
    const request = window.__codexDetailRequests[2];
    applyCodexDetailResponse({
      type: 'codex-detail-response',
      requestId: request.requestId,
      detail: { threadId: 'agent-thread', messages: [{
        id: 'agent-message', kind: 'assistant', threadId: 'agent-thread', turnId: 'agent-turn',
        text: 'Subagent completed its investigation.', hasDetail: true,
        detailLoaded: true, detailRevision: 4, createdAt: 4
      }] }
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(subagentGroup).toHaveAttribute('open', '');
  await expect(subagentGroup).toContainText('Subagent completed its investigation.');

  await (await conversationView(page)).evaluate(() => applyCodexEvent({
    type: 'message-updated',
    message: {
      id: 'agent-message', kind: 'assistant', threadId: 'agent-thread', turnId: 'agent-turn',
      hasDetail: true, detailRevision: 8, createdAt: 4, updatedAt: 8
    }
  }));
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexDetailRequests.length)).toBe(4);
  await (await conversationView(page)).evaluate(async () => {
    const request = window.__codexDetailRequests[3];
    applyCodexDetailResponse({
      requestId: request.requestId,
      detail: { threadId: 'agent-thread', messages: [{
        id: 'agent-message', kind: 'assistant', threadId: 'agent-thread', turnId: 'agent-turn',
        text: 'Subagent received a running update.', createdAt: 4, updatedAt: 8
      }] }
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(subagentGroup).toContainText('Subagent received a running update.');
  await (await conversationView(page)).evaluate(() => {
    document.querySelector('.codex-subagent-group').open = false;
    applyCodexState({ activeSubagentCount: 1 });
  });
  const subagentJump = (await conversationView(page)).getByRole('button', { name: 'Jump to active subagent' });
  await expect(subagentJump).toBeVisible();
  await expect(subagentJump.locator('xpath=..')).toHaveAttribute('id', 'session-attention-rail');
  await subagentJump.click();
  await expect(subagentGroup).toHaveAttribute('open', '');
  expect(pageErrors).toEqual([]);
});

test('Codex active-subagent jump ignores a later completed group', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'subagent-jump';
    activeToolKey = 'codex';
    codexState = { ...createDefaultCodexState(), status: 'running', threadId: 'root-thread' };
    codexMessages = [
      { id: 'root-start', kind: 'turn-start', threadId: 'root-thread', turnId: 'root-turn', createdAt: 1 },
      { id: 'active-start', kind: 'turn-start', threadId: 'active-child', turnId: 'active-turn', createdAt: 2 },
      { id: 'active-message', kind: 'assistant', threadId: 'active-child', turnId: 'active-turn',
        text: 'The current subagent is still working.', createdAt: 3 },
      { id: 'completed-start', kind: 'turn-start', threadId: 'completed-child', turnId: 'completed-turn', createdAt: 4 },
      { id: 'completed-message', kind: 'assistant', threadId: 'completed-child', turnId: 'completed-turn',
        text: 'This later DOM group already finished.', createdAt: 5 },
      { id: 'completed-end', kind: 'turn-end', threadId: 'completed-child', turnId: 'completed-turn',
        status: 'completed', createdAt: 6 }
    ];
    codexPendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState({ activeSubagentCount: 2, activeSubagentThreadIds: ['active-child', 'starting-child'] });
    commitCodexChatRender();
  });

  const activeGroup = (await conversationView(page)).locator('.codex-subagent-group[data-codex-thread-id="active-child"]');
  const completedGroup = (await conversationView(page)).locator('.codex-subagent-group[data-codex-thread-id="completed-child"]');
  await expect(activeGroup).not.toHaveAttribute('open', '');
  await expect(completedGroup).not.toHaveAttribute('open', '');

  await (await conversationView(page)).getByRole('button', { name: 'Jump to active subagent' }).click();
  await expect(activeGroup).not.toHaveAttribute('open', '');
  await expect(completedGroup).not.toHaveAttribute('open', '');

  await (await conversationView(page)).evaluate(() => applyCodexState({
    activeSubagentCount: 1,
    activeSubagentThreadIds: ['active-child']
  }));
  await (await conversationView(page)).getByRole('button', { name: 'Jump to active subagent' }).click();

  await expect(activeGroup).toHaveAttribute('open', '');
  await expect(completedGroup).not.toHaveAttribute('open', '');
});

test('mobile Codex live updates keep authored text size and the conversation tail reachable', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });

  const result = await (await conversationView(page)).evaluate(async () => {
    activeSessionId = 'mobile-text-sizing';
    activeToolKey = 'codex';
    codexState = { ...createDefaultCodexState(), status: 'running', threadId: 'root-thread' };
    codexMessages = Array.from({ length: 24 }, (_, index) => ({
      id: `history-${index}`,
      kind: 'assistant',
      threadId: 'root-thread',
      turnId: `history-turn-${index}`,
      text: `Earlier conversation message ${index} with enough text to occupy several lines on a phone viewport.`,
      createdAt: index + 1
    }));
    codexMessages.push(
      { id: 'live-message', kind: 'assistant', threadId: 'root-thread', turnId: 'live-turn',
        text: 'Live assistant text before the tool group updates.', createdAt: 30 },
      { id: 'tool-one', kind: 'tool', threadId: 'root-thread', turnId: 'live-turn',
        name: 'Read', toolStatus: 'completed', createdAt: 31 }
    );
    codexPendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    commitCodexChatRender();

    const chat = document.getElementById('codex-chat-container');
    chat.scrollTop = chat.scrollHeight;
    const beforeFontSize = getComputedStyle(document.querySelector('[data-codex-key="message-live-message"] .codex-message')).fontSize;

    codexMessages.push(
      { id: 'tool-two', kind: 'tool', threadId: 'root-thread', turnId: 'live-turn',
        name: 'Grep', toolStatus: 'completed', createdAt: 32 },
      { id: 'tool-three', kind: 'tool', threadId: 'root-thread', turnId: 'live-turn',
        name: 'Read', toolStatus: 'completed', createdAt: 33 },
      { id: 'tail-message', kind: 'assistant', threadId: 'root-thread', turnId: 'live-turn',
        text: 'CONVERSATION_TAIL_REMAINS_VISIBLE', createdAt: 34 }
    );
    commitCodexChatRender();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const tail = document.querySelector('[data-codex-key="message-tail-message"]');
    return {
      textSizeAdjust: getComputedStyle(document.documentElement).webkitTextSizeAdjust,
      beforeFontSize,
      afterFontSize: getComputedStyle(document.querySelector('[data-codex-key="message-live-message"] .codex-message')).fontSize,
      tailText: tail?.textContent || '',
      distanceFromBottom: chat.scrollHeight - chat.clientHeight - chat.scrollTop
    };
  });

  expect(result).toEqual({
    textSizeAdjust: '100%',
    beforeFontSize: '14px',
    afterFontSize: '14px',
    tailText: expect.stringContaining('CONVERSATION_TAIL_REMAINS_VISIBLE'),
    distanceFromBottom: 0
  });
});

test('Codex unlocks resume controls after the server rejects recovery', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'failing-resume';
    activeToolKey = 'codex';
    codexState = { ...codexState, status: 'idle', resuming: false };
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    document.getElementById('codex-resume-panel').classList.add('active');
    window.fetch = async url => {
      if (String(url).includes('codex-resume-threads')) {
        return new Response(JSON.stringify({ success: true, items: [{
          id: 'retry-thread', title: 'Retry conversation', questions: ['Retry conversation', 'Second question'], updatedAt: 100
        }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // 模拟 WebSocket 状态先于失败的 HTTP 响应到达。
      applyCodexState({ resuming: false, canAbort: false });
      return new Response(JSON.stringify({ error: 'thread already has an active writer' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    applyCodexState({});
  });

  await (await conversationView(page)).evaluate(() => selectCodexResumeThread('busy-thread'));

  await expect((await conversationView(page)).locator('#codex-state-bar')).not.toContainText('Resuming conversation');
  await expect((await conversationView(page)).locator('#codex-resume-panel')).toContainText('already has an active writer');
  await expect((await conversationView(page)).locator('#codex-resume-btn')).toBeEnabled();
  await expect((await conversationView(page)).locator('#codex-fork-btn')).toBeEnabled();
  await expect((await conversationView(page)).locator('#codex-abort-btn')).toBeDisabled();

  await (await conversationView(page)).evaluate(() => toggleCodexResumePanel());
  await expect((await conversationView(page)).locator('#codex-resume-panel .claude-resume-item')).toContainText('Retry conversation');
  expect(pageErrors).toEqual([]);
});

test('Codex status renders current primary and secondary rate-limit windows', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    codexMessages = [{
      id: 'status-current-schema',
      kind: 'status',
      title: 'Codex status',
      model: 'gpt-test',
      effort: 'high',
      account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 48, windowDurationMins: 10080, resetsAt: 2000000000 },
        secondary: null
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          primary: { usedPercent: 48, windowDurationMins: 10080, resetsAt: 2000000000 },
          secondary: null
        },
        codex_spark: {
          limitId: 'codex_spark',
          limitName: 'GPT-Codex-Spark',
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2000100000 },
          secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 2000600000 }
        }
      }
    }];
    codexPendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    commitCodexChatRender();
  });

  const card = (await conversationView(page)).locator('.codex-status-card');
  await expect(card).toContainText('user@example.com · plus');
  const items = card.locator('.codex-status-item');
  await expect(items.filter({ hasText: 'Weekly limit' }).filter({ hasText: '52% left' })).toHaveCount(1);
  await expect(items.filter({ hasText: 'GPT-Codex-Spark · 5h limit' }).filter({ hasText: '80% left' })).toHaveCount(1);
  await expect(items.filter({ hasText: 'GPT-Codex-Spark · Weekly limit' }).filter({ hasText: '90% left' })).toHaveCount(1);
  expect(pageErrors).toEqual([]);
});

test('Codex queues a status request until a new session socket opens', async ({ page }) => {
  await page.addInitScript(() => {
    window.__codexSocketSends = [];
    window.WebSocket = class DeferredWebSocket {
      constructor() { this.readyState = 0; window.__codexSocket = this; }
      send(value) { window.__codexSocketSends.push(JSON.parse(value)); }
      close() { this.readyState = 3; }
      open() { this.readyState = 1; this.onopen?.(); }
    };
  });
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'new-empty-session';
    activeToolKey = 'codex';
    initCodexSession(activeSessionId);
    requestCodexStatus();
  });
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexSocketSends)).toEqual([]);

  await (await conversationView(page)).evaluate(() => window.__codexSocket.open());
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexSocketSends)).toEqual([{ type: 'codex-status' }]);
});

test('Codex shows per-turn context energy and context compaction controls', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    const now = Date.now();
    activeSessionId = 'test-codex-context';
    activeToolKey = 'codex';
    codexState = {
      ...codexState,
      status: 'idle',
      threadId: 'root-thread',
      canCompact: true,
      compacting: false
    };
    codexMessages = [
      { id: 'context-user', kind: 'user', text: 'Check the project', turnId: 'context-turn', createdAt: now - 4000 },
      { id: 'context-assistant', kind: 'assistant', text: 'The project looks good.', turnId: 'context-turn', createdAt: now - 1000, completedAtMs: now - 800 },
      { id: 'context-end', kind: 'turn-end', turnId: 'context-turn', createdAt: now - 700,
        context: { usedTokens: 45000, remainingTokens: 213000, contextWindow: 258000, remainingPercent: 83 } },
      { id: 'context-compaction', kind: 'compaction', providerId: 'compact-item', turnId: 'compact-turn',
        compactionStatus: 'completed', createdAt: now - 500, completedAtMs: now - 400 }
    ];
    codexPendingPermissions = [];
    window.__codexSent = null;
    activeSessionHydrated = true;
    currentSocket = {
      readyState: 1,
      send: data => { window.__codexSent = JSON.parse(data); }
    };
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState(codexState);
    commitCodexChatRender();
  });

  const meter = (await conversationView(page)).locator('.codex-context-meter');
  await expect(meter).toHaveText('213K / 258K (83%)');
  await expect(meter).toHaveAttribute('style', /83%/);
  const meterColors = await meter.evaluate(element => ({
    color: getComputedStyle(element).color,
    background: getComputedStyle(element).backgroundColor,
    fill: getComputedStyle(element, '::before').backgroundColor
  }));
  expect(meterColors).toEqual({
    color: 'rgb(18, 95, 52)',
    background: 'rgb(239, 250, 243)',
    fill: 'rgb(188, 235, 201)'
  });
  await expect((await conversationView(page)).locator('.codex-compaction-card')).toContainText('Context compacted');

  await (await conversationView(page)).locator('#codex-control-rail').evaluate(element => { element.scrollLeft = element.scrollWidth; });
  const compactButton = (await conversationView(page)).getByRole('button', { name: 'Compact' });
  await expect(compactButton).toBeInViewport();
  await expect(compactButton).toBeEnabled();
  await compactButton.click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexSent)).toEqual({ type: 'codex-compact' });
  await expect(compactButton).toBeDisabled();
  await expect(compactButton).toHaveText('Compacting');

  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('codex-context-and-compaction.png'), fullPage: true });
});

test('Codex renders warning cards and paginates four-line prompt history with full-text copy', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/api/sessions/test-codex-prompts/codex-prompts**', async route => {
    const url = new URL(route.request().url());
    const offset = Number(url.searchParams.get('offset') || 0);
    const count = offset === 0 ? 30 : 5;
    const items = Array.from({ length: count }, (_, index) => {
      const itemIndex = offset + index;
      return {
        id: `prompt-${itemIndex}`,
        threadId: 'prompt-thread',
        text: itemIndex === 0
          ? 'Line one of the complete prompt.\nLine two stays visible.\nLine three stays visible.\nLine four stays visible.\nLine five is clamped.\nLine six must still be copied.'
          : `Historical prompt ${itemIndex + 1}`,
        createdAt: Date.now() - itemIndex * 1000
      };
    });
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ success: true, items, offset, nextOffset: offset + count, total: 35, hasMore: offset + count < 35 })
    });
  });
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'test-codex-prompts';
    activeToolKey = 'codex';
    codexState = { ...codexState, status: 'idle', threadId: 'prompt-thread' };
    codexMessages = [{
      id: 'model-warning',
      kind: 'event',
      level: 'warning',
      text: 'This session was recorded with model A but is resuming with model B.'
    }];
    copyTextToClipboard = async text => { window.__copiedPrompt = text; };
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState(codexState);
    commitCodexChatRender();
  });

  const warning = (await conversationView(page)).locator('.codex-warning-card');
  await expect(warning).toContainText('recorded with model A');
  await expect(warning.locator('button')).toHaveCount(0);

  await (await conversationView(page)).locator('#codex-control-rail').evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await (await conversationView(page)).locator('#codex-prompts-btn').click();
  const panel = (await conversationView(page)).locator('#codex-prompt-panel');
  await expect(panel).toHaveClass(/active/);
  await expect(panel.locator('.codex-prompt-item')).toHaveCount(30);
  await expect(panel.locator('.codex-prompt-header')).toContainText('30 / 35');
  const firstPrompt = panel.locator('.codex-prompt-text').first();
  await expect.poll(() => firstPrompt.evaluate(element => getComputedStyle(element).webkitLineClamp)).toBe('4');
  await panel.locator('.codex-prompt-copy').first().click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__copiedPrompt)).toContain('Line six must still be copied.');

  await panel.getByRole('button', { name: 'Load more' }).click();
  await expect(panel.locator('.codex-prompt-item')).toHaveCount(35);
  await expect(panel.locator('.codex-prompt-header')).toContainText('35 / 35');
  await expect(panel.getByRole('button', { name: 'Load more' })).toHaveCount(0);

  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('codex-warning-and-prompts.png'), fullPage: true });
});

test('Codex selects a skill with a removable floating bubble and sends structured skill input', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/api/sessions/test-codex-skills/codex-skills**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, skills: [
      {
        name: 'pdf',
        path: '/workspace/.agents/skills/pdf/SKILL.md',
        description: 'Create, inspect, and edit PDF documents.',
        enabled: true,
        scope: 'repo',
        interface: { displayName: 'PDF tools', shortDescription: 'Work reliably with PDF documents.' }
      },
      {
        name: 'review',
        path: '/workspace/.agents/skills/review/SKILL.md',
        description: 'Review repository changes.',
        enabled: true,
        scope: 'repo',
        interface: { displayName: 'Repository review', shortDescription: 'Review the current repository.' }
      },
      {
        name: 'pdf-personal',
        path: '/home/test/.codex/skills/pdf/SKILL.md',
        description: 'Personal PDF workflow.',
        enabled: true,
        scope: 'user',
        interface: { displayName: 'PDF tools', shortDescription: 'Use the personal PDF workflow.' }
      },
      {
        name: 'issues',
        path: '/opt/plugins/issues/skills/issues/SKILL.md',
        description: 'Analyze tracked issues.',
        enabled: true,
        scope: 'plugin',
        interface: { displayName: 'Issue analysis', shortDescription: 'Analyze issues from installed plugins.' }
      }
    ], errors: [] })
  }));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'test-codex-skills';
    activeToolKey = 'codex';
    codexState = { ...codexState, status: 'running', threadId: 'skills-thread' };
    codexMessages = [];
    codexPendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState(codexState);
    commitCodexChatRender();
  });

  const workingBox = await (await conversationView(page)).locator('.codex-working-indicator').boundingBox();
  expect(workingBox).not.toBeNull();
  await (await conversationView(page)).evaluate(() => applyCodexState({ status: 'idle' }));
  await (await conversationView(page)).locator('#codex-control-rail').evaluate(element => { element.scrollLeft = element.scrollWidth; });
  const skillsButton = (await conversationView(page)).getByRole('button', { name: 'Skills' });
  await expect(skillsButton).toBeInViewport();
  const buttonBoxBefore = await skillsButton.boundingBox();
  await skillsButton.click();
  const skillPanel = (await conversationView(page)).locator('#codex-skill-panel');
  await expect(skillPanel).toHaveClass(/active/);
  await expect(skillPanel.getByRole('searchbox', { name: 'Search skills' })).toBeFocused();
  await expect(skillPanel.locator('.codex-skill-section-title > span:first-child')).toHaveText(['Current project', 'Personal', 'Other']);
  await expect(skillPanel.locator('.codex-skill-source')).toHaveText(['Project', 'Project', 'Personal', 'Plugin']);
  const projectPdfSkill = skillPanel.locator('[data-codex-skill-path="/workspace/.agents/skills/pdf/SKILL.md"]');
  await expect(projectPdfSkill.locator('.codex-skill-item-name > span:first-child')).toHaveText('pdf');
  await expect(projectPdfSkill).toContainText('Work reliably with PDF documents.');
  await expect(projectPdfSkill.locator('.codex-skill-full-name')).toHaveCount(0);
  await expect(projectPdfSkill.locator('.codex-skill-directory')).toHaveText('Dir · pdf');
  await expect(projectPdfSkill.locator('.codex-skill-directory')).toHaveAttribute('title', 'pdf');

  const search = skillPanel.getByRole('searchbox', { name: 'Search skills' });
  await search.evaluate(element => { window.__codexSkillSearchElement = element; });
  await search.fill('/opt/plugins');
  await expect.poll(async () => (await conversationView(page)).evaluate(() => (
    window.__codexSkillSearchElement === document.getElementById('codex-skill-search')
    && document.activeElement === window.__codexSkillSearchElement
  ))).toBe(true);
  await expect(skillPanel.locator('.codex-skill-section-title > span:first-child')).toHaveText(['Search results']);
  await expect(skillPanel.locator('.codex-skill-item')).toHaveCount(1);
  await expect(skillPanel.locator('.codex-skill-item')).toContainText('issues');
  await search.fill('');
  await page.screenshot({ path: testInfo.outputPath('codex-skill-search.png'), fullPage: true });

  await skillPanel.locator('[data-codex-skill-path="/workspace/.agents/skills/pdf/SKILL.md"]').click();

  const bubble = (await conversationView(page)).locator('.codex-skill-bubble');
  await expect(bubble).toContainText('Skill · pdf');
  const bubbleBox = await bubble.boundingBox();
  const inputBox = await (await conversationView(page)).locator('#cmd-input').boundingBox();
  const buttonBoxAfter = await skillsButton.boundingBox();
  expect(Math.abs(bubbleBox.x - inputBox.x)).toBeLessThanOrEqual(2);
  expect(Math.abs((bubbleBox.y + bubbleBox.height) - inputBox.y)).toBeLessThanOrEqual(2);
  await expect((await conversationView(page)).locator('#composer-skill-prefix')).toHaveClass(/active/);
  expect(buttonBoxAfter).toEqual(buttonBoxBefore);

  await bubble.getByRole('button', { name: 'Remove selected skill' }).click();
  await expect(bubble).toHaveCount(0);
  await skillsButton.click();
  await expect(skillPanel.locator('.codex-skill-section-title').first().locator('span').first()).toHaveText('Recently used');
  await expect(skillPanel.locator('.codex-skill-section').first().locator('.codex-skill-item')).toHaveCount(1);
  await skillPanel.locator('.codex-skill-section').first()
    .locator('[data-codex-skill-path="/workspace/.agents/skills/pdf/SKILL.md"]').click();
  await expect(bubble).toBeVisible();

  await (await conversationView(page)).evaluate(() => {
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: value => { window.__codexSkillSent = JSON.parse(value); } };
    handleComposerSocketOpen();
  });
  await (await conversationView(page)).locator('#cmd-input').fill('Analyze the attached report');
  await (await conversationView(page)).locator('#send-btn').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__codexSkillSent)).toMatchObject({
    type: 'codex-input',
    text: 'Analyze the attached report',
    attachmentIds: [],
    skills: [{ name: 'pdf', path: '/workspace/.agents/skills/pdf/SKILL.md' }]
  });
  await (await conversationView(page)).evaluate(() => handleComposerSendResult({
    type: 'send-result', accepted: true, clientMessageId: window.__codexSkillSent.clientMessageId
  }));
  await expect(bubble).toHaveCount(0);

  await (await conversationView(page)).evaluate(() => {
    codexMessages = [{
      id: 'resumed-skill-message',
      kind: 'user',
      text: 'Analyze the attached report',
      createdAt: Date.now(),
      skills: [{ name: 'pdf', path: '/workspace/.agents/skills/pdf/SKILL.md' }]
    }];
    commitCodexChatRender();
  });
  const messageBlock = (await conversationView(page)).locator('[data-codex-key="message-resumed-skill-message"]');
  const messageSkills = messageBlock.locator('.codex-message-skills');
  const messageBubble = messageBlock.locator('.codex-message.user');
  const messageMeta = messageBlock.locator('.codex-message-meta');
  await expect(messageMeta.locator('time')).toBeVisible();
  await expect(messageSkills.locator('.codex-message-skill')).toHaveText('Skill · pdf');
  const sentSkillBox = await messageSkills.boundingBox();
  const sentMessageBox = await messageBubble.boundingBox();
  expect(Math.abs(sentSkillBox.x - sentMessageBox.x)).toBeLessThanOrEqual(2);
  expect(Math.abs((sentSkillBox.y + sentSkillBox.height) - sentMessageBox.y)).toBeLessThanOrEqual(2);
  await expect.poll(() => messageBlock.evaluate(element => Array.from(element.children).map(child => child.className))).toEqual([
    'codex-message-skills', 'codex-message user claude-md', 'codex-message-meta'
  ]);
  await expect.poll(() => messageMeta.evaluate(element => Array.from(element.children).map(child => child.tagName))).toEqual(['TIME']);

  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('codex-skill-selection.png'), fullPage: true });
});

test('Claude approval stays inline and its bubble preserves reading state', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'claude-code';
    claudeStatus = 'thinking';
    claudeState = { ...claudeState, status: 'thinking', pendingPermissionCount: 1 };
    claudePendingPermissions = [{
      id: 'claude-approval-1',
      toolUseId: 'claude-tool-1',
      toolName: 'Bash',
      title: 'Bash requires approval',
      reason: 'Allow this command to run?',
      input: { command: 'npm test' },
      status: 'pending'
    }];
    claudeMessages = [{
      id: 'claude-tool-message-1',
      kind: 'tool',
      name: 'Bash',
      toolUseId: 'claude-tool-1',
      input: { command: 'npm test' },
      createdAt: Date.now()
    }, ...Array.from({ length: 24 }, (_, index) => ({
      id: `claude-message-${index}`,
      kind: 'assistant',
      text: `Claude follow-up item ${index + 1}.\n\nExtra content keeps the approval above the reading position.`,
      createdAt: Date.now() + index + 1
    }))];

    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    commitClaudeChatRender();
    const chat = document.getElementById('claude-chat-container');
    chat.scrollTop = chat.scrollHeight;
  });

  const target = (await conversationView(page)).locator('[data-claude-permission-id="claude-approval-1"]');
  await expect(target).toHaveCount(1);
  await expect(target).not.toBeVisible();
  const claudeApprovalJump = (await conversationView(page)).getByRole('button', { name: 'Jump to pending Claude approval' });
  await expect(claudeApprovalJump.locator('xpath=..')).toHaveAttribute('id', 'session-attention-rail');
  await claudeApprovalJump.click();

  await expect(target).toBeVisible();
  await expect(target).toHaveClass(/claude-approval-focus/);
  await expect(target).toBeInViewport();
  await expect(target.getByRole('button', { name: 'Allow command' })).toBeVisible();
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('claude-approval-jump.png'), fullPage: true });
});

test('Claude shows one Working bubble and keeps controls in one freely scrolling row', async ({ page }, testInfo) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  const layout = await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'claude-code';
    claudeStatus = 'thinking';
    claudeState = { ...claudeState, status: 'thinking', canAbort: true, claudeSessionId: 'claude-current' };
    claudeMessages = [{ id: 'working-message', kind: 'assistant', text: 'Work in progress', createdAt: Date.now() }];
    claudePendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
    commitClaudeChatRender();
    const controlIds = page => Array.from(page.children).map(child => child.id
      || child.querySelector('button')?.id || child.querySelector('select')?.id || '');
    const groups = document.querySelectorAll('.claude-control-rail > .agent-control-group');
    const stateBar = document.getElementById('claude-state-bar');
    const indicator = document.querySelector('.claude-working-indicator');
    return {
      first: controlIds(groups[0]),
      second: controlIds(groups[1]),
      stateText: stateBar.textContent,
      indicatorPosition: indicator ? getComputedStyle(indicator).position : '',
      firstPageDisplay: getComputedStyle(groups[0]).display,
      secondPageDisplay: getComputedStyle(groups[1]).display,
      scrollSnapType: getComputedStyle(document.querySelector('.claude-control-rail')).scrollSnapType
    };
  });

  expect(layout.first).toEqual([
    'claude-model-picker-btn', 'claude-status-btn', 'claude-abort-btn', 'claude-resume-btn', 'claude-fork-btn'
  ]);
  expect(layout.second).toEqual([
    'claude-prompts-btn', 'claude-compact-btn', 'claude-permission-picker-btn', 'claude-skills-btn', 'claude-commands-btn'
  ]);
  expect(layout.stateText).not.toContain('Working');
  expect(layout.indicatorPosition).toBe('sticky');
  expect(layout.firstPageDisplay).toBe('flex');
  expect(layout.secondPageDisplay).toBe('flex');
  expect(layout.scrollSnapType).toBe('none');
  await expect((await conversationView(page)).getByRole('status', { name: 'Claude is working' })).toBeVisible();
  await expect((await conversationView(page)).locator('.claude-working-indicator')).toHaveCount(1);
  await expect((await conversationView(page)).getByText('Claude is working...', { exact: true })).toHaveCount(0);
  await expect((await conversationView(page)).locator('.claude-status')).toHaveCount(0);
  await expect((await conversationView(page)).locator('#claude-status-btn')).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('claude-primary-controls.png'), fullPage: true });
  await (await conversationView(page)).locator('.claude-control-rail').evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect((await conversationView(page)).getByRole('button', { name: 'Permission mode', exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('claude-secondary-controls.png'), fullPage: true });
});

test('responsive shell, bottom composer, and themes follow the new layout', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await page.evaluate(() => localStorage.removeItem('glad-theme'));
  await page.getByRole('button', { name: 'Settings' }).click();
  const appearance = page.locator('[data-settings-nav="appearance"]');
  if (await appearance.isVisible()) await appearance.click();
  await (await conversationView(page)).getByRole('button', { name: 'Dark', exact: true }).click();
  await expect((await conversationView(page)).locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('glad-theme'))).toBe('dark');
  await page.locator('#settings-modal-overlay').click({ position: { x: 5, y: 5 } });

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'claude-code';
    claudeStatus = 'idle';
    claudeState = { ...claudeState, status: 'idle', canAbort: false };
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
  });

  const geometry = await page.evaluate(() => {
    const composer = document.getElementById('terminal-controls').getBoundingClientRect();
    const send = document.getElementById('send-btn').getBoundingClientRect();
    const attachmentButton = document.getElementById('attachment-btn');
    const scheduleButton = document.getElementById('schedule-send-btn');
    const railElement = document.querySelector('.claude-control-rail');
    const attachment = attachmentButton.getBoundingClientRect();
    const schedule = scheduleButton.getBoundingClientRect();
    const rail = railElement.getBoundingClientRect();
    const firstAction = document.getElementById('claude-model-picker-btn').getBoundingClientRect();
    return {
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      composerBottom: composer.bottom,
      composerTop: composer.top,
      attachmentToScheduleGap: schedule.left - attachment.right,
      scheduleToFirstActionGap: firstAction.left - schedule.right,
      railToSendGap: send.left - rail.right,
      actionTops: [attachment.top, schedule.top, firstAction.top, send.top],
      actionHeights: [attachment.height, schedule.height, firstAction.height, send.height],
      lobbyVisible: getComputedStyle(document.getElementById('lobby-view')).display !== 'none',
      backVisible: getComputedStyle(document.getElementById('back-btn')).visibility !== 'hidden',
      resizerVisible: getComputedStyle(document.getElementById('sidebar-resizer')).display !== 'none',
      iconCount: document.querySelectorAll('.claude-control-rail .action-icon').length,
      utilityButtonsInRail: attachmentButton.parentElement === railElement && scheduleButton.parentElement === railElement,
      railScrollWidth: railElement.scrollWidth,
      railClientWidth: railElement.clientWidth,
      railOverflowX: getComputedStyle(railElement).overflowX
    };
  });

  expect(geometry.composerBottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
  expect(geometry.composerTop).toBeGreaterThan(geometry.viewportHeight / 2);
  expect(geometry.attachmentToScheduleGap).toBeGreaterThanOrEqual(7);
  expect(geometry.scheduleToFirstActionGap).toBeGreaterThanOrEqual(7);
  expect(geometry.railToSendGap).toBeGreaterThanOrEqual(10);
  expect(Math.max(...geometry.actionTops) - Math.min(...geometry.actionTops)).toBeLessThanOrEqual(1);
  expect(new Set(geometry.actionHeights.map(Math.round))).toEqual(new Set([40]));
  expect(geometry.iconCount).toBeGreaterThanOrEqual(7);
  expect(geometry.utilityButtonsInRail).toBe(true);
  expect(geometry.railOverflowX).toBe('auto');
  if (geometry.viewportWidth <= 480) expect(geometry.railScrollWidth).toBeGreaterThan(geometry.railClientWidth);
  await expect((await conversationView(page)).locator('#attachment-btn use')).toHaveAttribute('href', '#icon-file');
  await expect((await conversationView(page)).locator('#schedule-send-btn use')).toHaveAttribute('href', '#icon-schedule');
  await expect((await conversationView(page)).locator('#icon-schedule circle')).toHaveCount(1);
  await expect(page.locator('#schedule-create-button use')).toHaveAttribute('href', '#icon-calendar');
  await expect((await conversationView(page)).locator('#attach-image-btn')).toHaveCount(0);
  await expect((await conversationView(page)).locator('#codex-terminal-switch')).toHaveCount(0);
  await (await conversationView(page)).locator('#attachment-btn').focus();
  await expect((await conversationView(page)).locator('#composer-action-tooltip')).toHaveText('Attachment');
  await expect((await conversationView(page)).locator('#composer-action-tooltip')).toBeVisible();
  await (await conversationView(page)).locator('#claude-model-picker-btn').focus();
  await expect((await conversationView(page)).locator('#composer-action-tooltip')).toHaveText('Model');
  const touchTooltipState = await (await conversationView(page)).evaluate(() => {
    document.activeElement?.blur?.();
    hideComposerActionTooltip();
    const button = document.getElementById('attachment-btn');
    const box = button.getBoundingClientRect();
    const event = (type, x, pointerId = 71) => new PointerEvent(type, {
      bubbles: true, pointerType: 'touch', pointerId, clientX: x, clientY: box.y + box.height / 2
    });
    button.dispatchEvent(event('pointerdown', box.x + 10));
    button.dispatchEvent(event('pointermove', box.x + 35));
    button.dispatchEvent(event('pointerup', box.x + 35));
    const shownAfterSwipe = document.getElementById('composer-action-tooltip').classList.contains('visible');
    button.dispatchEvent(event('pointerdown', box.x + 10, 72));
    button.dispatchEvent(event('pointerup', box.x + 10, 72));
    return {
      shownAfterSwipe,
      shownAfterTap: document.getElementById('composer-action-tooltip').classList.contains('visible'),
      label: document.getElementById('composer-action-tooltip').textContent
    };
  });
  expect(touchTooltipState).toEqual({ shownAfterSwipe: false, shownAfterTap: true, label: 'Attachment' });
  if (geometry.viewportWidth >= 920) {
    expect(geometry.lobbyVisible).toBe(true);
    expect(geometry.backVisible).toBe(false);
    expect(geometry.resizerVisible).toBe(true);
  } else {
    expect(geometry.lobbyVisible).toBe(false);
    expect(geometry.backVisible).toBe(true);
    expect(geometry.resizerVisible).toBe(false);
  }

  await page.reload({ waitUntil: 'networkidle' });
  await expect((await conversationView(page)).locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(pageErrors).toEqual([]);
});

test('model pickers stay compact and normalize provider model data', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'codex';
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(false);
    applyCodexState({
      model: 'gpt-5.6-sol',
      effort: 'high',
      status: 'idle',
      models: [{
        id: 'gpt-5.6-sol',
        label: 'GPT-5.6-Sol',
        efforts: [
          { reasoningEffort: 'low', description: 'Fast' },
          { reasoningEffort: 'high', description: 'Deep' }
        ]
      }]
    });
  });

  const codexButton = (await conversationView(page)).locator('#codex-model-btn');
  await expect(codexButton).toHaveText('Model');
  await expect(codexButton).toHaveAttribute('title', 'Model and effort');
  expect(Math.round((await codexButton.boundingBox()).width)).toBe(40);
  await codexButton.click();
  await expect((await conversationView(page)).locator('#codex-model-panel')).toContainText('GPT-5.6-Sol');
  await expect((await conversationView(page)).locator('#codex-model-panel')).toContainText('low');
  await expect((await conversationView(page)).locator('#codex-model-panel')).toContainText('high');
  await expect((await conversationView(page)).locator('#codex-model-panel')).not.toContainText('[object Object]');

  await (await conversationView(page)).evaluate(() => {
    activeToolKey = 'claude-code';
    setClaudeModeEnabled(true);
    applyClaudeRuntimeConfig({
      defaultModel: 'deepseek-v4-pro[1m]',
      defaultEffort: 'max',
      models: [
        { value: 'default', label: 'Default', resolved: '' },
        { value: 'deepseek-v4-pro[1m]', label: 'Environment', resolved: 'deepseek-v4-pro[1m]' }
      ]
    });
    applyClaudeState({ model: 'deepseek-v4-pro[1m]', effort: 'max', status: 'idle' });
  });

  const claudeButton = (await conversationView(page)).locator('#claude-model-picker-btn');
  await expect(claudeButton).toHaveText('Model');
  await expect(claudeButton).toHaveAttribute('title', 'deepseek-v4-pro[1m] · Max');
  expect(Math.round((await claudeButton.boundingBox()).width)).toBe(40);
  await (await conversationView(page)).evaluate(() => {
    claudePickerOpen = 'model';
    renderClaudePicker('model');
  });
  await expect((await conversationView(page)).locator('#claude-picker-panel')).toContainText('Environment');
  await expect((await conversationView(page)).locator('#claude-picker-panel')).toContainText('deepseek-v4-pro[1m]');
  expect(pageErrors).toEqual([]);
});

test('Claude combines model and effort and presents refreshed status in its info panel', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/', { waitUntil: 'networkidle' });
  await (await conversationView(page)).evaluate(() => {
    activeSessionId = 'test-claude';
    activeToolKey = 'claude-code';
    claudeStatus = 'idle';
    claudeState = { ...claudeState, status: 'idle', model: 'sonnet', effort: 'medium' };
    claudeMessages = [];
    claudePendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: value => { window.__claudeSent = JSON.parse(value); } };
  });

  const modelButton = (await conversationView(page)).locator('#claude-model-picker-btn');
  await modelButton.click();
  const picker = (await conversationView(page)).locator('#claude-picker-panel');
  await expect(picker).toHaveClass(/combined/);
  await expect(picker.locator('.claude-picker-column')).toHaveCount(2);
  await expect(picker.locator('.claude-picker-title')).toHaveText(['Model', 'Effort']);
  await page.screenshot({ path: testInfo.outputPath('claude-model-effort-picker.png'), fullPage: true });
  await picker.locator('.claude-picker-column').nth(1).getByRole('button', { name: 'High', exact: true }).click();
  await expect((await conversationView(page)).locator('#claude-effort-select')).toHaveValue('high');
  await expect(picker).toBeVisible();
  await modelButton.click();

  const statusButton = (await conversationView(page)).locator('#claude-status-btn');
  await statusButton.click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__claudeSent)).toEqual({ type: 'claude-status' });
  await expect(statusButton).toBeDisabled();
  await expect(statusButton).toHaveText('Loading');
  await (await conversationView(page)).evaluate(() => applyClaudeEvent({
    type: 'message',
    message: {
      id: 'status-card-1',
      kind: 'status',
      title: 'Claude status',
      createdAt: Date.now(),
      usage: {
        totalCostUsd: 1.25, inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 30, cacheWriteTokens: 0
      },
      context: {
        model: 'deepseek-v4-pro[1m]', usedTokens: 36100, maxTokens: 200000,
        usedPercent: 18, remainingTokens: 163900
      }
    }
  }));

  const panel = (await conversationView(page)).getByRole('dialog', { name: 'Claude status', exact: true });
  await expect(panel).toBeVisible();
  const card = panel.locator('.claude-status-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('100 in · 20 out');
  await expect(card).toContainText('deepseek-v4-pro[1m]');
  await expect(card).toContainText('$1.25');
  await expect(card).toContainText('36.1K / 200.0K');
  await expect(card).toContainText('18% used');
  await expect(card).toContainText('163.9K tokens');
  await expect(statusButton).toBeEnabled();
  await expect(page.locator('#claude-usage-panel')).toHaveCount(0);
  await expect((await conversationView(page)).locator('.claude-context-size-badge')).toHaveCount(0);
  await expect((await conversationView(page)).locator('#claude-chat-container .claude-status-card')).toHaveCount(1);
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('claude-model-effort-and-usage.png'), fullPage: true });
  await panel.getByRole('button', { name: 'Close Claude status', exact: true }).click();
  await expect(panel).toBeHidden();
  await expect((await conversationView(page)).locator('#claude-info-content .claude-status-card')).toHaveCount(0);
});

test('Claude conversation settles tool state and keeps resume controls usable', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/api/sessions/test-claude/claude-resume-sessions*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      items: [{
        id: '11111111-1111-4111-8111-111111111111',
        updatedAt: Date.now(),
        name: 'Latest maintenance question',
        questions: ['Latest maintenance question', 'Previous architecture question']
      }]
    })
  }));
  await page.goto('/', { waitUntil: 'networkidle' });

  const scrollBefore = await (await conversationView(page)).evaluate(() => {
    const now = Date.now();
    activeSessionId = 'test-claude';
    activeToolKey = 'claude-code';
    claudeStatus = 'idle';
    claudeState = {
      ...claudeState,
      status: 'idle',
      pendingPermissionCount: 0,
      claudeSessionId: null,
      resumeSessionId: null
    };
    claudePendingPermissions = [];
    claudeMessages = [
      ...Array.from({ length: 18 }, (_, index) => ({
        id: `history-${index}`,
        kind: 'assistant',
        text: `Historical Claude response ${index + 1}.\n\nThis creates enough content to verify stable reading position.`,
        createdAt: now - 50000 + index
      })),
      { id: 'user-timed', kind: 'user', text: 'Run the test suite', turnId: 'turn-timed', createdAt: now - 3000 },
      { id: 'tool-timed', kind: 'tool', name: 'Bash', toolUseId: 'tool-timed', turnId: 'turn-timed', input: { command: 'npm test' }, createdAt: now - 2500, startedAtMs: now - 2500 },
      { id: 'result-timed', kind: 'tool-result', toolUseId: 'tool-timed', turnId: 'turn-timed', text: '31 tests passed', createdAt: now - 500, completedAtMs: now - 500 },
      { id: 'turn-end-timed', kind: 'turn-end', turnId: 'turn-timed', turnStatus: 'completed', durationMs: 2500, createdAt: now - 400 },
      { id: 'assistant-timed', kind: 'assistant', text: 'All tests passed.', turnId: 'turn-timed', createdAt: now - 350 }
    ];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
    commitClaudeChatRender();
    const tool = document.querySelector('[data-claude-key="tool-tool-timed"]');
    tool.open = true;
    const chat = document.getElementById('claude-chat-container');
    chat.scrollTop = Math.min(180, Math.max(0, chat.scrollHeight - chat.clientHeight - 100));
    const before = chat.scrollTop;
    claudeMessages.push({ id: 'late-event', kind: 'event', text: 'Late state update', createdAt: now });
    commitClaudeChatRender();
    return before;
  });

  const tool = (await conversationView(page)).locator('[data-claude-key="tool-tool-timed"]');
  await expect(tool).toHaveAttribute('open', '');
  await expect(tool.locator('.claude-tool-status')).not.toHaveText('running');
  await expect(tool.locator('.claude-tool-duration')).toHaveText('2s');
  await expect((await conversationView(page)).locator('.claude-message-time')).toHaveCount(20);
  await expect.poll(async () => (await conversationView(page)).locator('#claude-chat-container').evaluate(element => element.scrollTop)).toBeCloseTo(scrollBefore, 0);

  const controls = (await conversationView(page)).locator('.claude-control-rail').first();
  await expectInsideViewport(controls, page);
  const resumeButton = (await conversationView(page)).getByTitle('Choose a Claude session to resume');
  const forkButton = (await conversationView(page)).getByTitle('Fork a Claude session');
  await expect(resumeButton).toBeEnabled();
  await expect(forkButton).toBeEnabled();
  await resumeButton.click();
  const resumePanel = (await conversationView(page)).locator('#claude-resume-panel');
  await expect(resumePanel.getByText('Latest maintenance question')).toBeVisible();
  await expect(resumePanel.getByText('Previous architecture question')).toBeVisible();
  await resumeButton.click();
  await forkButton.click();
  const forkPanel = (await conversationView(page)).locator('#claude-fork-panel');
  await expect(forkPanel.getByText('Latest maintenance question')).toBeVisible();
  await expect(forkPanel.getByText('Previous architecture question')).toBeVisible();
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('claude-history-and-resume.png'), fullPage: true });
});

test('Claude supports edit diffs, image sends, and session forks', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/api/sessions/test-claude/attachments/images/chunks', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, complete: true, attachment: { id: 'image-claude-1', name: 'image.png', size: 12 } })
  }));
  await page.route('**/api/sessions/test-claude/attachments/files/chunks', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, complete: true, attachment: { id: 'file-claude-1', name: 'notes.txt', size: 18, kind: 'file' } })
  }));
  await page.route('**/api/sessions/test-claude/claude-resume-sessions*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, items: [{
      id: '22222222-2222-4222-8222-222222222222',
      updatedAt: Date.now(),
      name: 'Fork this Claude work',
      questions: ['Fork this Claude work', 'Original request']
    }] })
  }));
  await page.route('**/api/sessions/test-claude/claude-fork', async route => {
    const body = route.request().postDataJSON();
    expect(body.claudeSessionId).toBe('22222222-2222-4222-8222-222222222222');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, id: 'test-claude', claudeSessionId: '33333333-3333-4333-8333-333333333333' })
    });
  });
  await page.goto('/', { waitUntil: 'networkidle' });

  await (await conversationView(page)).evaluate(() => {
    const now = Date.now();
    activeSessionId = 'test-claude';
    activeToolKey = 'claude-code';
    claudeStatus = 'idle';
    claudeState = { ...claudeState, status: 'idle', claudeSessionId: 'claude-source', resumeSessionId: 'claude-source' };
    claudeMessages = [
      { id: 'edit-tool', kind: 'tool', name: 'Edit', toolUseId: 'edit-1', turnId: 'edit-turn', input: { file_path: 'lib/example.js', old_string: 'const oldValue = 1;', new_string: 'const newValue = 2;' }, createdAt: now - 2000, startedAtMs: now - 2000 },
      { id: 'edit-result', kind: 'tool-result', toolUseId: 'edit-1', turnId: 'edit-turn', text: 'Updated lib/example.js', createdAt: now - 500, completedAtMs: now - 500 },
      { id: 'edit-end', kind: 'turn-end', turnId: 'edit-turn', turnStatus: 'completed', durationMs: 1500, createdAt: now - 500 }
    ];
    claudePendingPermissions = [];
    document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
    document.getElementById('terminal-view').classList.add('active');
    setClaudeModeEnabled(true);
    applyClaudeState(claudeState);
    commitClaudeChatRender();
    activeSessionHydrated = true;
    currentSocket = { readyState: 1, send: value => { window.__claudeSent = JSON.parse(value); } };
    handleComposerSocketOpen();
  });

  const editTool = (await conversationView(page)).locator('[data-claude-key="tool-edit-tool"]');
  await editTool.locator(':scope > summary').click();
  await expect(editTool.locator('.codex-diff-line.del')).toContainText('-const oldValue = 1;');
  await expect(editTool.locator('.codex-diff-line.add')).toContainText('+const newValue = 2;');

  await (await conversationView(page)).locator('#attachment-file-input').setInputFiles({
    name: 'diagram.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  });
  await expect((await conversationView(page)).locator('.attachment-chip')).toContainText('diagram.png');
  await (await conversationView(page)).locator('#cmd-input').fill('Describe this diagram');
  await (await conversationView(page)).locator('#send-btn').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__claudeSent)).toMatchObject({
    type: 'claude-input', text: 'Describe this diagram', attachmentIds: ['image-claude-1']
  });
  await expect((await conversationView(page)).locator('#send-btn')).toBeDisabled();
  await (await conversationView(page)).evaluate(() => applyClaudeState({ status: 'thinking', canAbort: true }, { providerStateReceived: true }));
  await expect((await conversationView(page)).locator('#send-btn')).toBeDisabled();
  await (await conversationView(page)).evaluate(() => handleComposerSendResult({
    type: 'send-result', accepted: true, clientMessageId: window.__claudeSent.clientMessageId
  }));
  await (await conversationView(page)).evaluate(() => applyClaudeState({ status: 'idle', canAbort: false }, { providerStateReceived: true }));
  await expect((await conversationView(page)).locator('#send-btn')).toBeEnabled();

  await (await conversationView(page)).locator('#attachment-file-input').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Review these notes')
  });
  await expect((await conversationView(page)).locator('.attachment-chip.file')).toContainText('notes.txt');
  await (await conversationView(page)).locator('#cmd-input').fill('Review the attachment');
  await (await conversationView(page)).locator('#send-btn').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => window.__claudeSent)).toMatchObject({
    type: 'claude-input', text: 'Review the attachment', attachmentIds: [], fileAttachmentIds: ['file-claude-1']
  });
  await (await conversationView(page)).evaluate(() => handleComposerSendResult({
    type: 'send-result', accepted: true, clientMessageId: window.__claudeSent.clientMessageId
  }));
  await (await conversationView(page)).evaluate(() => applyClaudeState({ status: 'idle', canAbort: false }, { providerStateReceived: true }));

  await (await conversationView(page)).evaluate(() => toggleClaudeForkPanel());
  await expect((await conversationView(page)).getByText('Fork this Claude work')).toBeVisible();
  await (await conversationView(page)).locator('#claude-fork-panel [data-claude-history-action]').click();
  await expect.poll(async () => (await conversationView(page)).evaluate(() => claudeState.claudeSessionId)).toBe('33333333-3333-4333-8333-333333333333');
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('claude-p2-features.png'), fullPage: true });
});
