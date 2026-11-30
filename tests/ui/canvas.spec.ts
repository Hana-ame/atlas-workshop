import { test, expect, type Page } from '@playwright/test';

const ROOM = '/team/design';

async function openCanvas(page: Page) {
  await page.goto(ROOM);
  await expect(page.locator('.react-flow')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.react-flow__node').first()).toBeVisible({ timeout: 20_000 });
}

test.describe('Canvas UI · real click & drag', () => {
  test('loads canvas with seed nodes', async ({ page }) => {
    await openCanvas(page);
    expect(await page.locator('.react-flow__node').count()).toBeGreaterThan(0);
  });

  test('drags a node and its transform changes', async ({ page }) => {
    await openCanvas(page);
    const node = page.locator('.react-flow__node').first();
    const before = await node.getAttribute('style');
    const box = await node.boundingBox();
    if (!box) throw new Error('node has no bounding box');

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + 160,
      box.y + box.height / 2 + 100,
      { steps: 12 }
    );
    await page.mouse.up();
    await page.waitForTimeout(400);

    expect(await node.getAttribute('style')).not.toBe(before);
  });

  test('clicking a node selects it', async ({ page }) => {
    await openCanvas(page);
    const node = page.locator('.react-flow__node').first();
    await node.click();
    await expect(node).toHaveClass(/selected/, { timeout: 5_000 });
  });

  test('pans the canvas', async ({ page }) => {
    await openCanvas(page);
    const viewport = page.locator('.react-flow__viewport');
    const before = await viewport.getAttribute('style');
    const pane = await page.locator('.react-flow__pane').boundingBox();
    if (!pane) throw new Error('no pane');

    await page.mouse.move(pane.x + 40, pane.y + pane.height - 40);
    await page.mouse.down();
    await page.mouse.move(pane.x + 240, pane.y + pane.height - 140, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(300);

    expect(await viewport.getAttribute('style')).not.toBe(before);
  });

  test('zooms with the mouse wheel', async ({ page }) => {
    await openCanvas(page);
    const viewport = page.locator('.react-flow__viewport');
    const before = await viewport.getAttribute('style');

    await page.mouse.move(700, 450);
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(300);

    expect(await viewport.getAttribute('style')).not.toBe(before);
  });

  test('theme toggle reacts to click', async ({ page }) => {
    await openCanvas(page);
    const btn = page.locator('button[aria-label*="切换"]').first();
    const before = await btn.getAttribute('aria-label');
    await btn.click();
    await expect(btn).not.toHaveAttribute('aria-label', before ?? '');
  });


  test('Ctrl+K opens the search palette', async ({ page }) => {
    await openCanvas(page);
    await page.keyboard.press('Control+k');
    await expect(page.locator('input[placeholder*="搜节点"]')).toBeVisible({ timeout: 5_000 });
  });

  test('history drawer opens from the toolbar', async ({ page }) => {
    await openCanvas(page);
    await page.locator('button[title*="历史"]').first().click();
    await expect(page.getByText('版本历史与回档')).toBeVisible({ timeout: 5_000 });
  });

  test('export blueprint triggers a JSON download', async ({ page }) => {
    await openCanvas(page);
    const downloadPromise = page.waitForEvent('download', { timeout: 10_000 });
    await page.locator('button[title*="导出"]').first().click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/json/i);
  });

  test('import button opens a file chooser', async ({ page }) => {
    await openCanvas(page);
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 5_000 });
    await page.locator('button[title*="导入"]').first().click();
    expect(await chooserPromise).toBeTruthy();
  });

  test('elyfn manage page renders', async ({ page }) => {
    await page.goto('/manage');
    await expect(page.locator('body')).toContainText(/elyfn/i);
  });
});
