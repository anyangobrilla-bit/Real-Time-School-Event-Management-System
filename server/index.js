// Entry point: `npm start`
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createApp } from './app.js';
import { seedData } from './seed.js';
import { generateVapidKeys } from './webpush.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || join(root, 'data');
const port = Number(process.env.PORT || 3000);

// Session secret: from the environment, or generated once and kept in the data folder.
function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = join(dataDir, '.secret');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(dataDir, { recursive: true });
  const secret = randomBytes(32).toString('hex');
  writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

// VAPID keys identify this server to browser push services. From the
// environment, or generated once and kept in the data folder.
function loadVapid() {
  const subject = process.env.VAPID_SUBJECT || 'mailto:events@school.example';
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject };
  }
  const file = join(dataDir, '.vapid.json');
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, JSON.stringify(generateVapidKeys()), { mode: 0o600 });
  }
  return { ...JSON.parse(readFileSync(file, 'utf8')), subject };
}

const adminKey = process.env.ADMIN_KEY || 'admin-demo-key';
if (!process.env.ADMIN_KEY) {
  console.warn('ADMIN_KEY is not set; using the demo key "admin-demo-key". Set ADMIN_KEY before deploying.');
}

const { server, hub } = createApp({
  dataDir,
  seed: seedData,
  publicDir: join(root, 'public'),
  adminKey,
  secret: loadSecret(),
  vapid: loadVapid(),
});

server.listen(port, () => {
  console.log(`School events server running at http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    hub.close();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
