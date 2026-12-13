const { test, expect } = require('@playwright/test');

async function deleteAllSessions(request) {
  const res = await request.get('/api/sessions');
  if (!res.ok()) return;
  const sessions = await res.json();
  for (const session of sessions) {
    await request.delete(`/api/sessions/${encodeURIComponent(session.id)}`);
  }
}

test.beforeEach(async ({ request }) => {
  await deleteAllSessions(request);
});

test.afterEach(async ({ request }) => {
  await deleteAllSessions(request);
});

test('lobby header arranges buttons into three groups without wrapping or overflow', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });

  const layout = await page.evaluate(() => {
    const groups = Array.from(document.querySelectorAll('#lobby .header-action-group'));
    const actions = document.querySelector('#lobby .header-actions');
    const buttons = Array.from(actions.querySelectorAll('button'));
    const tops = new Set(buttons.map(button => Math.round(button.getBoundingClientRect().top)));
    return {
      groupCount: groups.length,
      singleRow: tops.size === 1,
      overflow: actions.scrollWidth > actions.clientWidth + 1,
      groups: groups.map(group =>
        Array.from(group.querySelectorAll('button')).map(button => ({
          id: button.id || '',
          title: button.title,
          primary: button.classList.contains('primary'),
          ariaLabel: button.getAttribute('aria-label') || ''
        }))
      )
    };
  });

  expect(layout.groupCount).toBe(3);
  expect(layout.singleRow).toBe(true);
  expect(layout.overflow).toBe(false);
  expect(layout.groups.map(group => group.length)).toEqual([1, 4, 2]);
  expect(layout.groups[0][0].id).toBe('skill-hall-button');
  expect(layout.groups[1][0].title).toBe('New AI session');
  expect(layout.groups[1][0].primary).toBe(true);
  expect(layout.groups[1][1].title).toBe('New group chat');
  expect(layout.groups[1][1].primary).toBe(false);
  expect(layout.groups[1][2].id).toBe('history-sessions-button');
  expect(layout.groups[1][2].primary).toBe(false);
  expect(layout.groups[1][3].id).toBe('schedule-create-button');
  expect(layout.groups[1][3].primary).toBe(false);
  expect(layout.groups[2][0].id).toBe('usage-dashboard-button');
  expect(layout.groups[2][0].primary).toBe(false);
  expect(layout.groups[2][1].id).toBe('app-settings-button');
  expect(layout.groups[2][1].primary).toBe(false);
  await expect(page.locator('#schedule-create-button use')).toHaveAttribute('href', '#icon-calendar');

  // Desktop narrow sidebar (300px) must keep all 7 buttons on one row without overflow.
  const isSplit = await page.evaluate(() => typeof isSplitLayout === 'function' && isSplitLayout());
  if (isSplit) {
    await page.evaluate(() => window.gladLayout.applySidebarWidth(300));
    await page.waitForTimeout(100);
    const narrow = await page.evaluate(() => {
      const actions = document.querySelector('#lobby .header-actions');
      const buttons = Array.from(actions.querySelectorAll('button'));
      const tops = new Set(buttons.map(button => Math.round(button.getBoundingClientRect().top)));
      return {
        singleRow: tops.size === 1,
        overflow: actions.scrollWidth > actions.clientWidth + 1
      };
    });
    expect(narrow.singleRow).toBe(true);
    expect(narrow.overflow).toBe(false);
    await page.evaluate(() => window.gladLayout.applySidebarWidth(348));
  }
});

test('lobby history supports CLI/date filtering, preview, and continuous multi-restore until back to lobby', async ({ page, request }) => {
  await page.goto('/', { waitUntil: 'networkidle' });

  await page.click('#history-sessions-button');
  await expect(page.locator('#lobby-history-view')).toHaveClass(/active/);
  await expect(page.locator('#lobby-history-back-btn')).toBeVisible();

  // Switch to Codex tab (current working directory has multiple valid fixture threads).
  const codexTab = page.locator('[data-history-tool="codex"]');
  await expect(codexTab).toBeVisible();
  if (!(await codexTab.evaluate(el => el.classList.contains('active')))) {
    await codexTab.click();
  }
  await expect(page.locator('.lobby-history-card').nth(1)).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.lobby-history-group-header').first()).toBeVisible();

  const cards = page.locator('.lobby-history-card');
  const firstKey = await cards.nth(0).getAttribute('data-history-card-key');
  const secondKey = await cards.nth(1).getAttribute('data-history-card-key');
  expect(firstKey).toBeTruthy();
  expect(secondKey).toBeTruthy();

  // Clicking the card body expands preview by default and must NOT restore/create a session.
  await page.locator(`[data-history-card-key="${firstKey}"] .lobby-history-card-info`).click();
  await expect(page.locator(`[data-history-card-key="${firstKey}"] .lobby-history-preview-panel`)).toBeVisible({ timeout: 15000 });
  expect((await (await request.get('/api/sessions')).json()).length).toBe(0);

  // Clicking the card body again collapses preview, still without restoring.
  await page.locator(`[data-history-card-key="${firstKey}"] .lobby-history-card-info`).click();
  await expect(page.locator(`[data-history-card-key="${firstKey}"] .lobby-history-preview-panel`)).toHaveCount(0);
  expect((await (await request.get('/api/sessions')).json()).length).toBe(0);

  // Explicit click on the restore button restores #1, stays on history view, and updates badge.
  await page.locator(`[data-history-restore-key="${firstKey}"]`).click();
  await expect(page.locator(`[data-history-card-key="${firstKey}"]`)).toHaveClass(/state-restored/, { timeout: 20000 });
  await expect(page.locator('#lobby-history-view')).toHaveClass(/active/);
  await expect(page.locator('#lobby-history-restored-badge')).toHaveText('Restored 1');

  // Restore #2 continuously without leaving history view.
  await page.locator(`[data-history-restore-key="${secondKey}"]`).click();
  await expect(page.locator(`[data-history-card-key="${secondKey}"]`)).toHaveClass(/state-restored/, { timeout: 20000 });
  await expect(page.locator('#lobby-history-view')).toHaveClass(/active/);
  await expect(page.locator('#lobby-history-restored-badge')).toHaveText('Restored 2');

  // Switch to Antigravity tab, test date filter, and continuously restore a 3rd session!
  await page.locator('[data-history-tool="antigravity"]').click();
  await expect(page.locator('.lobby-history-card').first()).toBeVisible({ timeout: 15000 });
  await page.fill('#lobby-history-date-input', '2000-01-01');
  await expect(page.locator('.lobby-history-empty')).toBeVisible();
  await page.click('#lobby-history-date-clear');
  await expect(page.locator('.lobby-history-card').first()).toBeVisible();
  const agyKey = await page.locator('.lobby-history-card').first().getAttribute('data-history-card-key');
  await page.locator(`[data-history-restore-key="${agyKey}"]`).click();
  await expect(page.locator(`[data-history-card-key="${agyKey}"]`)).toHaveClass(/state-restored/, { timeout: 20000 });
  await expect(page.locator('#lobby-history-view')).toHaveClass(/active/);
  await expect(page.locator('#lobby-history-restored-badge')).toHaveText('Restored 3');

  // Click Back to Lobby -> exits history view and shows all 3 restored sessions.
  await page.click('#lobby-history-back-btn');
  await expect(page.locator('#lobby-history-view')).not.toHaveClass(/active/);
  await expect(page.locator('#sessions-list .session-card')).toHaveCount(3, { timeout: 10000 });

  // Re-opening history marks already-open conversations as 已打开.
  await page.click('#history-sessions-button');
  await expect(page.locator('#lobby-history-view')).toHaveClass(/active/);
  await page.locator('[data-history-tool="codex"]').click();
  await expect(page.locator(`[data-history-card-key="${firstKey}"]`)).toHaveClass(/state-already-open/, { timeout: 15000 });
  await expect(page.locator(`[data-history-restore-key="${firstKey}"]`)).toBeDisabled();
  await page.click('#lobby-history-back-btn');
});

test('startup restore banner polls until restoring completes', async ({ page }) => {
  let calls = 0;
  await page.route('**/api/config', route => {
    calls += 1;
    const restoring = calls <= 1;
    return route.fulfill({
      json: {
        defaultWorkingDirectory: '/tmp/glad',
        version: 'dev',
        restoreSessions: true,
        restoreStatus: { restoring, total: 3, completed: restoring ? 1 : 3, failed: 0 }
      }
    });
  });

  await page.goto('/', { waitUntil: 'networkidle' });
  const banner = page.locator('#lobby-restore-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Restoring previous sessions (1/3)');
  await expect(banner).toBeHidden({ timeout: 5000 });
});
