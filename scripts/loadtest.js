// Load test: opens many WebSocket clients, then sends live score updates and
// measures how long each update takes to reach every client.
//
//   npm run loadtest                        # starts its own server
//   npm run loadtest -- --clients 2000 --updates 100
//   npm run loadtest -- --url http://localhost:3000 --admin-key <key>
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, a, i, all) => (a.startsWith('--') ? [...pairs, [a.slice(2), all[i + 1]]] : pairs), [])
);
const CLIENTS = Number(args.clients || 1000);
const UPDATES = Number(args.updates || 50);
const INTERVAL = Number(args.interval || 100);
let base = args.url;
let adminKey = args['admin-key'] || 'loadtest-key';
let server, dataDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

async function startServer() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  dataDir = mkdtempSync(join(tmpdir(), 'school-events-load-'));
  const port = 3900 + Math.floor(Math.random() * 90);
  server = spawn(process.execPath, [join(root, 'server/index.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ADMIN_KEY: adminKey, SESSION_SECRET: 'load' },
    stdio: 'ignore',
  });
  base = `http://localhost:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('server did not start');
}

async function post(path, body, token, method = 'POST') {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function main() {
  if (!base) await startServer();
  const wsUrl = base.replace(/^http/, 'ws') + '/ws';
  const admin = await post('/api/login', { name: 'Load Admin', studentId: 'LOAD-ADMIN', adminKey });
  if (!admin.token) throw new Error('admin login failed: ' + JSON.stringify(admin));
  const start = new Date(Date.now() + 86400000).toISOString();
  const end = new Date(Date.now() + 90000000).toISOString();
  const match = await post('/api/events', { title: 'Load Test Match', category: 'sports', start, end, homeTeam: 'A', awayTeam: 'B' }, admin.token);

  // Each update carries a number in its commentary note; record when it was sent.
  const sentAt = new Map();
  const latencies = [];
  let delivered = 0;

  console.log(`Opening ${CLIENTS} WebSocket connections to ${wsUrl} ...`);
  const t0 = performance.now();
  const sockets = [];
  for (let batch = 0; batch < CLIENTS; batch += 100) {
    const opened = [];
    for (let i = batch; i < Math.min(CLIENTS, batch + 100); i++) {
      const ws = new WebSocket(wsUrl);
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type !== 'event.updated' || msg.data.id !== match.id) return;
        const n = Number(msg.data.live.feed[0]?.text.split('#')[1]);
        if (sentAt.has(n)) {
          latencies.push(performance.now() - sentAt.get(n));
          delivered++;
        }
      };
      opened.push(new Promise((resolve, reject) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: 'hello' }));
          resolve();
        };
        ws.onerror = reject;
      }));
      sockets.push(ws);
    }
    await Promise.all(opened);
  }
  const connectMs = performance.now() - t0;
  await sleep(500);
  const health = await (await fetch(base + '/api/health')).json();
  console.log(`Connected ${health.connections} clients in ${(connectMs / 1000).toFixed(2)} s`);

  console.log(`Sending ${UPDATES} live updates, one every ${INTERVAL} ms ...`);
  for (let n = 1; n <= UPDATES; n++) {
    sentAt.set(n, performance.now());
    await post(`/api/events/${match.id}/live`, { homeScore: n, note: `update #${n}` }, admin.token);
    await sleep(INTERVAL);
  }
  await sleep(2000);

  const expected = UPDATES * CLIENTS;
  latencies.sort((a, b) => a - b);
  const result = {
    clients: CLIENTS,
    updates: UPDATES,
    deliveries: `${delivered} of ${expected} (${((delivered / expected) * 100).toFixed(2)}%)`,
    latency_ms: {
      p50: +pct(latencies, 50).toFixed(1),
      p95: +pct(latencies, 95).toFixed(1),
      p99: +pct(latencies, 99).toFixed(1),
      max: +latencies.at(-1).toFixed(1),
    },
  };
  console.log(JSON.stringify(result, null, 2));

  for (const ws of sockets) ws.close();
  if (server) {
    server.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  server?.kill();
  process.exit(1);
});
