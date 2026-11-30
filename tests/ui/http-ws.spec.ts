import { test, expect } from '@playwright/test';

test.describe('HTTP & WebSocket assertions', () => {
  test('health and agent schema respond', async ({ request }) => {
    const health = await request.get('/api/health');
    expect(health.status()).toBe(200);
    expect(await health.text()).toContain('"ok":true');

    const schema = await request.get('/api/agent/schema');
    expect(schema.status()).toBe(200);
    expect(await schema.text()).toContain('inspectEndpoint');
  });

  test('agent ops without key is rejected', async ({ request }) => {
    const res = await request.post('/api/rooms/ui-e2e/ops', {
      data: { actor: 'ui-test', expectedRevision: 0, ops: [] },
    });
    expect([401, 403]).toContain(res.status());
  });

  test('websocket handshake opens and closes cleanly', async ({ page }) => {
    await page.goto('/team/design');
    const result = await page.evaluate(() => new Promise<{ open: boolean; code?: number }>((resolve) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?room=ui-e2e&cid=probe`);
      const timer = setTimeout(() => resolve({ open: false }), 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        ws.close();
        resolve({ open: true });
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve({ open: false });
      };
    }));
    expect(result.open).toBe(true);
  });

  test('invalid websocket upgrade is rejected', async ({ page }) => {
    await page.goto('/team/design');
    const status = await page.evaluate(async () => {
      const res = await fetch('/ws?room=ui-e2e&cid=bad', {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
      });
      return res.status;
    });
    expect(status).toBeGreaterThanOrEqual(400);
  });
});
