const { conversationView } = require('./helpers/conversation');
const { test, expect } = require('@playwright/test');
const { mockVisualViewport } = require('./helpers/visual-viewport');

function roomSnapshot() {
  return {
    id: 'scroll-room', historyId: 'scroll-history', name: 'Scroll regression', snapshotRevision: 1,
    members: [{ id: 'reviewer', displayName: 'Reviewer', toolKey: 'codex', toolName: 'Codex', status: 'running', available: true }],
    entries: Array.from({ length: 48 }, (_, index) => ({
      id: `entry-${index}`, sequence: index + 1, type: index % 2 ? 'session' : 'user',
      memberId: index % 2 ? 'reviewer' : undefined, status: index === 47 ? 'running' : 'completed',
      createdAt: 1700000000000 + index * 1000,
      text: `Message ${index + 1}\n\n` + `Paragraph ${index + 1} contains enough detail to span several lines and exercise folding.\n\n`.repeat(12)
    }))
  };
}

async function openScrollingRoom(page) {
  const room = roomSnapshot();
  let socket;
  await page.route('**/api/rooms/scroll-room', route => route.fulfill({ json: room }));
  await page.routeWebSocket('**/ws/rooms?roomId=scroll-room', ws => {
    socket = ws;
    ws.send(JSON.stringify({ type: 'room-snapshot', room, timedInputs: [] }));
  });
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate(() => openRoom('scroll-room'));
  await expect((await conversationView(page)).locator('#room-message-list .room-entry')).toHaveCount(48);
  await expect.poll(() => Boolean(socket)).toBe(true);
  return {
    room,
    async update(change) {
      change(room);
      room.snapshotRevision++;
      socket.send(JSON.stringify({ type: 'room-snapshot', room, timedInputs: [] }));
      await expect.poll(async () => (await conversationView(page)).evaluate(() => activeRoom.snapshotRevision)).toBe(room.snapshotRevision);
    }
  };
}

async function readingPosition(page) {
  return (await conversationView(page)).locator('#room-message-list').evaluate(list => {
    const top = list.getBoundingClientRect().top;
    const entry = [...list.children].find(element => element.getBoundingClientRect().bottom > top);
    return { id: entry.dataset.roomEntryId, offset: entry.getBoundingClientRect().top - top, scrollTop: list.scrollTop };
  });
}

async function readMiddle(page) {
  await (await conversationView(page)).locator('#room-message-list').evaluate(list => {
    list.scrollTo({ top: (list.scrollHeight - list.clientHeight) * .6, behavior: 'instant' });
    window.scrollProbeEntry = [...list.children].find(entry => entry.getBoundingClientRect().top > list.getBoundingClientRect().top + 40);
  });
  return readingPosition(page);
}

async function expectSamePosition(page, before) {
  await expect.poll(() => readingPosition(page)).toEqual(before);
  // Detect delayed folding, smooth scrolling, or a stale animation callback.
  await page.waitForTimeout(250);
  expect(await readingPosition(page)).toEqual(before);
}

test('multiple references preserve message nodes, focus, expansion and reading position', async ({ page }) => {
  await openScrollingRoom(page);
  await readMiddle(page);
  const entryId = await (await conversationView(page)).evaluate(() => scrollProbeEntry.dataset.roomEntryId);
  const entry = (await conversationView(page)).locator(`[data-room-entry-id="${entryId}"]`);
  await entry.locator('.room-entry-bubble').click();
  await expect(entry).toHaveClass(/expanded/);
  const before = await readingPosition(page);
  await entry.dispatchEvent('pointerdown', { pointerType: 'touch', clientX: 20, clientY: 20 });
  await page.waitForTimeout(650);
  await entry.dispatchEvent('pointerup', { pointerType: 'touch', clientX: 20, clientY: 20 });
  await expectSamePosition(page, before);
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(1);
  expect(await (await conversationView(page)).evaluate(() => scrollProbeEntry.isConnected && scrollProbeEntry.querySelector('.room-entry-bubble').isConnected)).toBe(true);
  await expect(entry).toHaveClass(/expanded/);

  // Use the next visible message without asking Playwright to scroll it into view.
  await (await conversationView(page)).evaluate(() => scrollProbeEntry.nextElementSibling.querySelector('.room-selection-circle').click());
  await expectSamePosition(page, before);
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(2);
  await (await conversationView(page)).locator('.room-context-chip.quote').first().click();
  await expectSamePosition(page, before);
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(1);
});

test('selection captures author clicks, keeps zero selections, and cancel preserves the draft', async ({ page }) => {
  const stream = await openScrollingRoom(page);
  await readMiddle(page);
  const entryId = await (await conversationView(page)).evaluate(() => scrollProbeEntry.dataset.roomEntryId);
  const entry = (await conversationView(page)).locator(`[data-room-entry-id="${entryId}"]`);
  await (await conversationView(page)).locator('#room-input').fill('Keep this draft');
  await entry.dispatchEvent('pointerdown', { pointerType: 'touch', clientX: 20, clientY: 20 });
  await page.waitForTimeout(650);
  await entry.dispatchEvent('pointerup', { pointerType: 'touch', clientX: 20, clientY: 20 });
  await expect(entry).toHaveClass(/selected/);
  await entry.locator('.room-entry-author').click();
  await expect(entry).not.toHaveClass(/selected/);
  await expect((await conversationView(page)).locator('#room-selection-count')).toHaveText('0 selected');
  await expect((await conversationView(page)).locator('#room-selection-preview')).toBeDisabled();
  await expect((await conversationView(page)).locator('#room-selection-cancel')).toBeVisible();
  await entry.locator('.room-entry-author').click();
  await expect(entry).toHaveClass(/selected/);
  await stream.update(room => { room.entries.push({ id: 'new-live-message', type: 'user', status: 'completed', text: 'A new message', createdAt: Date.now() }); });
  await expect((await conversationView(page)).locator('[data-room-entry-id="new-live-message"] .room-selection-circle')).toBeVisible();
  await (await conversationView(page)).locator('#room-selection-cancel').click();
  await expect((await conversationView(page)).locator('#room-view')).not.toHaveClass(/room-selecting/);
  await expect((await conversationView(page)).locator('#room-input')).toHaveValue('Keep this draft');
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(0);
});

test('streamed snapshots keep history still and preserve anchors when earlier content changes', async ({ page }) => {
  const stream = await openScrollingRoom(page);
  await readMiddle(page);
  const entryId = await (await conversationView(page)).evaluate(() => scrollProbeEntry.dataset.roomEntryId);
  await (await conversationView(page)).locator(`[data-room-entry-id="${entryId}"] .room-entry-bubble`).click();
  await (await conversationView(page)).evaluate(() => { window.scrollProbeBubble = scrollProbeEntry.querySelector('.room-entry-bubble'); });
  const before = await readingPosition(page);
  for (let i = 0; i < 6; i++) {
    await stream.update(room => { room.entries.at(-1).text += `\n\nStreaming paragraph ${i}`; });
    await expectSamePosition(page, before);
    expect(await (await conversationView(page)).evaluate(() => scrollProbeEntry.isConnected)).toBe(true);
    expect(await (await conversationView(page)).evaluate(() => scrollProbeBubble.isConnected)).toBe(true);
  }
  await stream.update(room => { room.entries[0].text = 'Shortened earlier message'; });
  const after = await readingPosition(page);
  expect(after.id).toBe(before.id);
  expect(Math.abs(after.offset - before.offset)).toBeLessThan(1);
  expect(after.scrollTop).toBeLessThan(before.scrollTop);
  await stream.update(room => { room.entries.unshift({ ...room.entries[0], id: 'inserted-history', text: 'Inserted historical message' }); });
  const inserted = await readingPosition(page);
  expect(inserted.id).toBe(before.id);
  expect(Math.abs(inserted.offset - before.offset)).toBeLessThan(1);
});

test('reference jump highlights survive a streamed message update', async ({ page }) => {
  const stream = await openScrollingRoom(page);
  await (await conversationView(page)).evaluate(() => jumpToRoomEntry('entry-1'));
  const target = (await conversationView(page)).locator('[data-room-entry-id="entry-1"]');
  await expect(target).toHaveClass(/room-entry-jump/);
  await stream.update(room => { room.entries[1].text += '\n\nUpdated quoted response'; });
  await expect(target).toHaveClass(/room-entry-jump/);
});

test('following the bottom works and manual scrolling immediately stops following', async ({ page }) => {
  const stream = await openScrollingRoom(page);
  await (await conversationView(page)).locator('[data-room-entry-id="entry-47"] .room-entry-bubble').click();
  await (await conversationView(page)).locator('#room-message-list').evaluate(list => list.scrollTo({ top: list.scrollHeight, behavior: 'instant' }));
  for (let i = 0; i < 6; i++) {
    await stream.update(room => { room.entries.at(-1).text += '\n\nAnother paragraph in the expanded live response. '.repeat(5); });
    await expect.poll(async () => (await conversationView(page)).locator('#room-message-list').evaluate(list => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThan(2);
  }
  const before = await readMiddle(page);
  await stream.update(room => { room.entries.at(-1).text += '\n\nAn update after scrolling away'; });
  await expectSamePosition(page, before);
});

test('revision-only events retain rendered diagrams and message nodes', async ({ page }) => {
  const stream = await openScrollingRoom(page);
  const original = await readMiddle(page);
  await stream.update(room => { room.entries[1].text = '```mermaid\ngraph TD\n A[Start] --> B[Finish]\n```'; });
  await expectSamePosition(page, original);
  const entry = (await conversationView(page)).locator('[data-room-entry-id="entry-1"]');
  await expect(entry.locator('.markdown-diagram-output svg')).toHaveCount(0);
  await entry.locator('.room-entry-bubble').click();
  await expect(entry.locator('.markdown-diagram-output svg')).toBeVisible();
  const before = await readMiddle(page);
  await (await conversationView(page)).evaluate(() => { window.scrollProbeDiagram = document.querySelector('[data-room-entry-id="entry-1"] svg'); });
  await stream.update(() => {});
  await expectSamePosition(page, before);
  expect(await (await conversationView(page)).evaluate(() => scrollProbeEntry.isConnected && scrollProbeDiagram.isConnected)).toBe(true);
});

test('keyboard viewport changes preserve history and bottom following', async ({ page }) => {
  await mockVisualViewport(page, { iosStandalone: true });
  await openScrollingRoom(page);
  const before = await readMiddle(page);
  await (await conversationView(page)).evaluate(() => setTestVisualViewport({ height: 600, offsetTop: 40, scale: 1 }));
  await expectSamePosition(page, before);
  await (await conversationView(page)).evaluate(() => {
    const list = document.getElementById('room-message-list');
    list.scrollTo({ top: list.scrollHeight, behavior: 'instant' });
    setTestVisualViewport({ height: 500, offsetTop: 60, scale: 1 });
  });
  await expect.poll(async () => (await conversationView(page)).locator('#room-message-list').evaluate(list => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThan(2);
});


test('touch holds suppress text selection, cancel cleanly, and consume only one click', async ({ page }) => {
  await openScrollingRoom(page);
  await readMiddle(page);
  const entryId = await (await conversationView(page)).evaluate(() => scrollProbeEntry.dataset.roomEntryId);
  const entry = (await conversationView(page)).locator(`[data-room-entry-id="${entryId}"]`);
  await entry.dispatchEvent('pointerdown', {pointerType:'touch', clientX:20, clientY:20});
  expect(await entry.locator('.room-entry-text').evaluate(el => {
    const style = getComputedStyle(el);
    return style.getPropertyValue('user-select') || style.getPropertyValue('-webkit-user-select');
  })).toBe('none');
  await entry.dispatchEvent('pointermove', {pointerType:'touch', clientX:20, clientY:40});
  await expect(entry).not.toHaveClass(/room-entry-holding/);
  await page.waitForTimeout(600);
  await expect((await conversationView(page)).locator('#room-view')).not.toHaveClass(/room-selecting/);
  await entry.evaluate(el => { const range = document.createRange(); range.selectNodeContents(el.querySelector('.room-entry-text')); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); });
  await entry.dispatchEvent('pointerdown', {pointerType:'pen', clientX:20, clientY:20});
  await page.waitForTimeout(600);
  expect(await (await conversationView(page)).evaluate(() => getSelection().toString())).toBe('');
  await entry.dispatchEvent('pointerup', {pointerType:'pen'});
  await entry.dispatchEvent('click');
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(1);
  await entry.dispatchEvent('click');
  await expect((await conversationView(page)).locator('.room-context-chip.quote')).toHaveCount(0);
});

test('desktop hover provides selection without moving text; mouse drag remains text selection', async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch, 'Mouse-specific entry point');
  await openScrollingRoom(page);
  await readMiddle(page);
  const entryId = await (await conversationView(page)).evaluate(() => scrollProbeEntry.dataset.roomEntryId);
  const entry = (await conversationView(page)).locator(`[data-room-entry-id="${entryId}"]`);
  await (await conversationView(page)).locator('#room-title').hover();
  const before = await entry.locator('.room-entry-column').boundingBox();
  await entry.hover();
  await expect(entry.locator('.room-selection-circle')).toBeVisible();
  expect(await entry.locator('.room-entry-column').boundingBox()).toEqual(before);
  await entry.dispatchEvent('pointerdown', {pointerType:'mouse', clientX:20, clientY:20});
  await page.waitForTimeout(600);
  await expect(entry).not.toHaveClass(/room-entry-holding/);
  await expect((await conversationView(page)).locator('#room-view')).not.toHaveClass(/room-selecting/);
  await entry.dispatchEvent('pointerup', {pointerType:'mouse'});
  const text = await entry.locator('.room-entry-text p').first().boundingBox();
  await page.mouse.move(text.x + 2, text.y + text.height / 2);
  await page.mouse.down();
  await page.mouse.move(text.x + 70, text.y + text.height / 2, { steps:10 });
  await page.mouse.up();
  expect(await (await conversationView(page)).evaluate(() => getSelection().toString().length)).toBeGreaterThan(0);
  await entry.locator('.room-selection-circle').click();
  await expect(entry).toHaveClass(/selected/);
  expect(await entry.locator('.room-entry-column').boundingBox()).toEqual(before);
  await page.keyboard.press('Escape');
  await expect((await conversationView(page)).locator('#room-view')).not.toHaveClass(/room-selecting/);
});

test('long inline code inside group messages wraps within the bubble without horizontal scroll', async ({ page }) => {
  const digest = 'swr.cn-east-3.myhuaweicloud.com/botlink/aistudio@sha256:8826675f2ba1a71753777b8f9f171e63e4140a3b0dd06dc8075e56f0a78';
  const stream = await openScrollingRoom(page);
  await stream.update(room => {
    room.entries.push(
      {
        id: 'entry-long-user',
        sequence: 49,
        type: 'user',
        status: 'completed',
        createdAt: 1700000049000,
        text: `Image digest: \`${digest}\`\n\n\`\`\`sh\necho ${digest}\n\`\`\``
      },
      {
        id: 'entry-long-session',
        sequence: 50,
        type: 'session',
        memberId: 'reviewer',
        status: 'completed',
        createdAt: 1700000050000,
        text: `Verified \`${digest}\` successfully.`
      }
    );
  });

  const view = await conversationView(page);
  for (const id of ['entry-long-user', 'entry-long-session']) {
    const entry = view.locator(`[data-room-entry-id="${id}"]`);
    await expect(entry).toBeVisible();
    const metrics = await entry.evaluate(el => {
      const list = document.getElementById('room-message-list');
      const listRect = list.getBoundingClientRect();
      const bubble = el.querySelector('.room-entry-bubble');
      const bubbleRect = bubble.getBoundingClientRect();
      const inlineCodes = [...el.querySelectorAll('.claude-md :not(pre) > code')];
      const maxInlineRight = Math.max(...inlineCodes.map(node => node.getBoundingClientRect().right));
      const preCode = el.querySelector('.claude-md pre code');
      return {
        listScrollWidth: list.scrollWidth,
        listClientWidth: list.clientWidth,
        listLeft: listRect.left,
        listRight: listRect.right,
        bubbleLeft: bubbleRect.left,
        bubbleRight: bubbleRect.right,
        maxInlineRight,
        preWhiteSpace: preCode ? getComputedStyle(preCode).whiteSpace : null
      };
    });
    expect(metrics.listScrollWidth).toBeLessThanOrEqual(metrics.listClientWidth + 1);
    expect(metrics.bubbleLeft).toBeGreaterThanOrEqual(metrics.listLeft - 1);
    expect(metrics.bubbleRight).toBeLessThanOrEqual(metrics.listRight + 1);
    expect(metrics.maxInlineRight).toBeLessThanOrEqual(metrics.bubbleRight + 1);
    if (id === 'entry-long-user') {
      expect(metrics.preWhiteSpace).toBe('pre');
    }
  }
});
