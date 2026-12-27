const { conversationView } = require('./helpers/conversation');
const { test, expect } = require('@playwright/test');

async function checkedJSON(response) {
  const data = await response.json();
  expect(response.ok(), JSON.stringify(data)).toBe(true);
  return data;
}

async function waitIdle(page, sessionId) {
  await expect.poll(async () => (await (await page.request.get('/api/sessions')).json())
    .find(item => item.id === sessionId)?.status, { timeout: 20000 }).toBe('idle');
}

test('single-chat search filters by case and role, expands Markdown details, and never hijacks shortcuts', async ({ page }) => {
  test.setTimeout(60000);
  const claude = await checkedJSON(await page.request.post('/api/sessions', {
    data: { toolKey: 'claude-code', name: 'Searchable Claude' }
  }));
  const agy = await checkedJSON(await page.request.post('/api/sessions', {
    data: { toolKey: 'antigravity', name: 'Paged Searchable Agy' }
  }));

  try {
    await checkedJSON(await page.request.post(`/api/sessions/${claude.id}/input`, {
      data: { text: '__GLAD_E2E_LONG_REPLY__ LaunchAlphaToken with **bold** prompt' }
    }));
    await waitIdle(page, claude.id);

    await checkedJSON(await page.request.post(`/api/sessions/${claude.id}/input`, {
      data: { text: 'launchalphatoken lowercase follow up' }
    }));
    await waitIdle(page, claude.id);

    await checkedJSON(await page.request.post(`/api/sessions/${claude.id}/input`, {
      data: { text: 'Final unrelated turn' }
    }));
    await waitIdle(page, claude.id);

    await checkedJSON(await page.request.post(`/api/sessions/${agy.id}/antigravity-resume`, {
      data: { sessionId: 'agy-window-history-main' }
    }));

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.locator(`.session-card[data-session-id="${claude.id}"]`).getByRole('button', { name: 'Connect', exact: true }).click();
    const view = await conversationView(page);
    await expect(view.locator('#session-search-btn')).toBeVisible();

    const dialog = view.locator('#chat-search-overlay');
    await expect(dialog).not.toHaveClass(/active/);

    // Must NOT hijack Cmd/Ctrl+F or Cmd/Ctrl+K shortcuts.
    for (const shortcut of ['Control+f', 'Meta+f', 'Control+k', 'Meta+k']) {
      await page.keyboard.press(shortcut);
      await expect(dialog).not.toHaveClass(/active/);
    }

    await view.locator('#session-search-btn').click();
    await expect(dialog).toHaveClass(/active/);
    await expect(view.locator('#chat-search-member')).toBeHidden();

    const input = view.locator('#chat-search-input');
    await expect(input).toBeFocused();

    // Case-insensitive search matches both turns.
    await input.fill('LaunchAlphaToken');
    const cards = view.locator('#chat-search-results .chat-search-card');
    await expect(cards).toHaveCount(2);
    await expect(view.locator('#chat-search-stats')).toContainText(/matches? in 2 turns/);
    await expect(cards.first().locator('.chat-search-card-preview mark.chat-search-mark').first()).toBeVisible();

    // Match Case (Aa) narrows to only the exact-case turn.
    const caseBtn = view.locator('#chat-search-case-btn');
    await caseBtn.click();
    await expect(caseBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(cards).toHaveCount(1);
    await caseBtn.click();
    await expect(caseBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(cards).toHaveCount(2);

    // Role filtering: "Hidden answer ending" only exists in the assistant reply.
    await input.fill('Hidden answer ending');
    await expect(cards).toHaveCount(1);

    await view.locator('.chat-search-role-btn[data-search-role="user"]').click();
    await expect(cards).toHaveCount(0);
    await expect(view.locator('#chat-search-stats')).toHaveText('No matching conversations');

    await view.locator('.chat-search-role-btn[data-search-role="assistant"]').click();
    await expect(cards).toHaveCount(1);

    // Expand full Prompt + Reply Markdown detail and collapse cleanly.
    const card = cards.first();
    const headerBtn = card.locator('.chat-search-card-header');
    await expect(headerBtn).toHaveAttribute('aria-expanded', 'false');
    await headerBtn.click();
    await expect(headerBtn).toHaveAttribute('aria-expanded', 'true');

    const detail = card.locator('.chat-search-card-detail');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.chat-search-detail-section.prompt strong', { hasText: 'bold' })).toBeVisible();
    await expect(detail.locator('.chat-search-detail-section.reply mark.chat-search-mark')).toContainText('Hidden answer ending');

    await headerBtn.click();
    await expect(headerBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(detail).toBeHidden();

    // Escape closes dialog when focus is inside the dialog.
    await input.focus();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toHaveClass(/active/);

    // Verify full-history search finds older turns beyond initial Antigravity pagination.
    const backBtn = view.locator('#back-btn');
    if (await backBtn.isVisible()) await backBtn.click();
    await page.locator(`.session-card[data-session-id="${agy.id}"]`).getByRole('button', { name: 'Connect', exact: true }).click();
    const agyView = await conversationView(page);
    await expect(agyView.locator('#antigravity-chat-container')).toContainText('WINDOW_ASSISTANT_120');
    await expect(agyView.locator('#antigravity-chat-container')).not.toContainText('WINDOW_USER_003');

    await agyView.locator('#session-search-btn').click();
    await expect(agyView.locator('#chat-search-overlay')).toHaveClass(/active/);
    await agyView.locator('#chat-search-input').fill('WINDOW_USER_003');
    const agyCards = agyView.locator('#chat-search-results .chat-search-card');
    await expect(agyCards).toHaveCount(1);
    await agyCards.first().locator('.chat-search-card-header').click();
    await expect(agyCards.first().locator('.chat-search-detail-section.prompt')).toContainText('WINDOW_USER_003');
    await expect(agyCards.first().locator('.chat-search-detail-section.reply')).toContainText('WINDOW_ASSISTANT_003');
    await agyView.locator('#chat-search-close').click();
    await expect(agyView.locator('#chat-search-overlay')).not.toHaveClass(/active/);
  } finally {
    await page.request.delete(`/api/sessions/${claude.id}`);
    await page.request.delete(`/api/sessions/${agy.id}`);
  }
});

test('group-chat search finds deferred older entries, filters by member, and expands full detail', async ({ page }) => {
  test.setTimeout(60000);
  const group = await checkedJSON(await page.request.post('/api/rooms', {
    data: { name: 'Searchable Group' }
  }));
  const sessions = [];
  try {
    const alpha = await checkedJSON(await page.request.post('/api/sessions', {
      data: { toolKey: 'claude-code', name: 'Alpha' }
    }));
    const beta = await checkedJSON(await page.request.post('/api/sessions', {
      data: { toolKey: 'claude-code', name: 'Beta' }
    }));
    sessions.push(alpha, beta);

    await checkedJSON(await page.request.post(`/api/rooms/${group.id}/members`, { data: { sessionId: alpha.id } }));
    await checkedJSON(await page.request.post(`/api/rooms/${group.id}/members`, { data: { sessionId: beta.id } }));

    await checkedJSON(await page.request.post(`/api/sessions/${alpha.id}/input`, {
      data: { text: '__GLAD_E2E_LONG_REPLY__ Alpha archived needle prompt' }
    }));
    await waitIdle(page, alpha.id);

    await checkedJSON(await page.request.post(`/api/sessions/${alpha.id}/input`, {
      data: { text: 'Alpha latest visible turn' }
    }));
    await waitIdle(page, alpha.id);

    await checkedJSON(await page.request.post(`/api/sessions/${beta.id}/input`, {
      data: { text: 'Beta separate discussion topic' }
    }));
    await waitIdle(page, beta.id);

    const snapshot = await checkedJSON(await page.request.get(`/api/rooms/${group.id}`));
    const alphaMember = snapshot.members.find(m => m.displayName === 'Alpha');
    const betaMember = snapshot.members.find(m => m.displayName === 'Beta');
    expect(alphaMember?.id).toBeTruthy();
    expect(betaMember?.id).toBeTruthy();

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.evaluate(id => openRoom(id), group.id);
    const view = await conversationView(page);

    // Deferred old reply is not expanded in the room list initially.
    await expect(view.locator('#room-message-list')).not.toContainText('Hidden answer ending');
    await expect(view.locator('#room-search-btn')).toBeVisible();

    const dialog = view.locator('#chat-search-overlay');
    await page.keyboard.press('Control+f');
    await page.keyboard.press('Control+k');
    await expect(dialog).not.toHaveClass(/active/);

    await view.locator('#room-search-btn').click();
    await expect(dialog).toHaveClass(/active/);

    const memberSelect = view.locator('#chat-search-member');
    await expect(memberSelect).toBeVisible();

    await view.locator('#chat-search-input').fill('Hidden answer ending');
    const cards = view.locator('#chat-search-results .chat-search-card');
    await expect(cards).toHaveCount(1);
    await expect(cards.first().locator('.chat-search-card-preview mark.chat-search-mark').first()).toContainText('Hidden answer ending');

    // Member filter restricts results to the selected member.
    await memberSelect.selectOption(betaMember.id);
    await expect(cards).toHaveCount(0);
    await expect(view.locator('#chat-search-stats')).toHaveText('No matching conversations');

    await memberSelect.selectOption(alphaMember.id);
    await expect(cards).toHaveCount(1);

    // Clicking the row card expands full prompt and Alpha's reply.
    const headerBtn = cards.first().locator('.chat-search-card-header');
    await headerBtn.click();
    await expect(headerBtn).toHaveAttribute('aria-expanded', 'true');
    const detail = cards.first().locator('.chat-search-card-detail');
    await expect(detail.locator('.chat-search-detail-section.prompt')).toContainText('Alpha archived needle prompt');
    await expect(detail.locator('.chat-search-detail-section.reply')).toContainText('Alpha');
    await expect(detail.locator('.chat-search-detail-section.reply mark.chat-search-mark')).toContainText('Hidden answer ending');

    await headerBtn.click();
    await expect(headerBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(detail).toBeHidden();

    // Closing via close button hides the overlay cleanly.
    await view.locator('#chat-search-close').click();
    await expect(dialog).not.toHaveClass(/active/);
  } finally {
    await page.request.delete(`/api/rooms/${group.id}`);
    for (const session of sessions) await page.request.delete(`/api/sessions/${session.id}`);
  }
});
