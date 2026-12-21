import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { publishRoutingEvent, type RoutingAttemptEvent } from '../../lib/routing-events.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('Live routing SSE', () => {
  let app: Express;
  let dashToken: string;
  let server: Server | undefined;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(async () => {
    if (!server) return;
    const current = server;
    server = undefined;
    await new Promise<void>(resolve => current.close(() => resolve()));
  });

  async function listen(): Promise<string> {
    server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server!.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  const event: RoutingAttemptEvent = {
    type: 'attempt_end',
    ts: new Date().toISOString(),
    requestId: 'req-test',
    surface: 'anthropic',
    requestedModel: 'auto',
    attempt: 1,
    platform: 'test-provider',
    modelId: 'test-model',
    provider: 'Test Provider',
    keyLabel: 'test key',
    keyOrdinal: 0,
    endpointScope: null,
    outcome: 'ok',
    durationMs: 42,
    errorSummary: null,
  };

  it('requires a dashboard session', async () => {
    const base = await listen();
    const response = await fetch(`${base}/api/analytics/routing/live`);
    expect(response.status).toBe(401);
  });

  it('streams routing attempts to an authenticated dashboard', async () => {
    const base = await listen();
    const controller = new AbortController();
    const response = await fetch(`${base}/api/analytics/routing/live`, {
      headers: { Authorization: `Bearer ${dashToken}` },
      signal: controller.signal,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.body).toBeTruthy();

    try {
      // Publish AFTER fetch resolves: by then the route has written its replay
      // and installed the subscriber, so this exercises the live subscription.
      publishRoutingEvent(event);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = '';
      for (let i = 0; i < 10 && !received.includes('"requestId":"req-test"'); i += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }

      expect(received).toContain('event: routing_attempt');
      expect(received).toContain('"requestedModel":"auto"');
      expect(received).toContain('"platform":"test-provider"');
      expect(received).toContain('"outcome":"ok"');
      reader.cancel().catch(() => undefined);
    } finally {
      controller.abort();
    }
  });
});
