import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ADMIN_KEY = 'test-admin-key';

// Start a server on a random port with an empty, temporary database.
export async function startServer(options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'school-events-'));
  const app = createApp({
    dataDir,
    seed: null,
    publicDir: join(root, 'public'),
    adminKey: ADMIN_KEY,
    secret: 'test-secret',
    reminderIntervalMs: 3600000,
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, resolve));
  const base = `http://localhost:${app.server.address().port}`;

  const request = async (method, path, body, token) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };

  const login = async (name, studentId, adminKey) =>
    (await request('POST', '/api/login', { name, studentId, adminKey })).body;

  const stop = async () => {
    app.hub.close();
    await new Promise((resolve) => {
      app.server.close(resolve);
      app.server.closeAllConnections();
    });
    rmSync(dataDir, { recursive: true, force: true });
  };

  // Keep the app object itself (not a copy) so fields it updates later, such as lastPush, stay visible.
  return Object.assign(app, { base, request, login, stop, wsUrl: base.replace('http', 'ws') + '/ws' });
}

// WebSocket test client that records messages and can wait for one.
export async function connect(url, { token, lastSeq } = {}) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const client = {
    ws,
    messages,
    waitFor(match, timeoutMs = 2000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error('timed out waiting for message')), timeoutMs).unref();
      });
    },
    close() {
      ws.close();
    },
  };
  ws.send(JSON.stringify({ type: 'hello', token, lastSeq }));
  client.welcome = await client.waitFor((m) => m.type === 'welcome');
  return client;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sampleEvent(overrides = {}) {
  const start = new Date(Date.now() + 2 * 86400000);
  return {
    title: 'Science Fair',
    category: 'academic',
    location: 'Library',
    start: start.toISOString(),
    end: new Date(start.getTime() + 3 * 3600000).toISOString(),
    ...overrides,
  };
}
