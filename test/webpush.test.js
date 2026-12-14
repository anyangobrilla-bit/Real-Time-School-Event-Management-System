import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createECDH, createHmac, createDecipheriv, randomBytes, verify } from 'node:crypto';
import { encrypt, generateVapidKeys, vapidAuthorization, publicKeyObject } from '../server/webpush.js';
import { startServer, connect, sleep, ADMIN_KEY } from './helpers.js';

const b64u = (b) => Buffer.from(b).toString('base64url');
const hmac = (k, d) => createHmac('sha256', k).update(d).digest();

// A browser's side of a push subscription: its key pair and auth secret.
function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } };
}

// Decrypt the way a browser does (RFC 8291), to prove the server's output is readable.
function decrypt(body, { ecdh, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const uaPublic = ecdh.getPublicKey();
  const ikm = hmac(hmac(auth, ecdh.computeSecret(asPublic)), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([d.update(ciphertext.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString();
}

test('payload encryption can be decrypted by the subscriber (RFC 8291)', () => {
  const browser = browserKeys();
  const body = encrypt(JSON.stringify({ title: 'Hello' }), browser.keys);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  assert.deepEqual(JSON.parse(decrypt(body, browser)), { title: 'Hello' });
});

test('VAPID header carries a valid ES256 signature for the push service origin', () => {
  const keys = { ...generateVapidKeys(), subject: 'mailto:events@school.example' };
  const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, Date.parse('2026-12-14T09:00:00Z'));
  const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, keys.publicKey);
  const [h, c, s] = token.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:events@school.example');
  assert.equal(claims.exp, Date.parse('2026-12-14T21:00:00Z') / 1000);
  const ok = verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKeyObject(keys.publicKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  assert.ok(ok);
});

// ---- end to end, with a stand-in push service on localhost ----

let srv, pushService, received, respondWith, admin, amina, brian;

before(async () => {
  received = [];
  respondWith = 201;
  pushService = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(respondWith).end();
    });
  });
  await new Promise((r) => pushService.listen(0, r));
  srv = await startServer({ vapid: { ...generateVapidKeys(), subject: 'mailto:events@school.example' } });
  admin = await srv.login('Admin', 'STAFF-01', ADMIN_KEY);
  amina = await srv.login('Amina Wanjiru', 'ST1001');
  brian = await srv.login('Brian Otieno', 'ST1002');
});

after(async () => {
  await srv.stop();
  pushService.close();
});

const endpoint = (name) => `http://localhost:${pushService.address().port}/push/${name}`;

test('the server publishes its VAPID public key', async () => {
  const res = await srv.request('GET', '/api/push/key');
  assert.equal(res.body.publicKey, srv.push.publicKey);
});

test('invalid subscriptions are refused', async () => {
  const bad = await srv.request('POST', '/api/push/subscribe', { subscription: { endpoint: endpoint('x'), keys: { p256dh: 'abc', auth: 'def' } } }, amina.token);
  assert.equal(bad.status, 400);
  const anon = await srv.request('POST', '/api/push/subscribe', { subscription: { endpoint: endpoint('x'), keys: browserKeys().keys } });
  assert.equal(anon.status, 401);
});

test('a student whose browser is closed gets the announcement as an encrypted push', async () => {
  const phone = browserKeys();
  const ok = await srv.request('POST', '/api/push/subscribe', { subscription: { endpoint: endpoint('amina'), keys: phone.keys } }, amina.token);
  assert.equal(ok.status, 200);

  received.length = 0;
  await srv.request('POST', '/api/announcements', { title: 'Assembly moved to 10:00', body: 'Sports field setup.' }, admin.token);
  await srv.lastPush;
  assert.equal(received.length, 1);
  const msg = received[0];
  assert.equal(msg.url, '/push/amina');
  assert.equal(msg.headers['content-encoding'], 'aes128gcm');
  assert.equal(msg.headers.ttl, '86400');
  assert.match(msg.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  const payload = JSON.parse(decrypt(msg.body, phone));
  assert.equal(payload.title, 'Assembly moved to 10:00');
  assert.equal(payload.body, 'Sports field setup.');
});

test('no push is sent to a student who has the app open (they get it live instead)', async () => {
  const phone = browserKeys();
  await srv.request('POST', '/api/push/subscribe', { subscription: { endpoint: endpoint('brian'), keys: phone.keys } }, brian.token);
  const open = await connect(srv.wsUrl, { token: brian.token });
  received.length = 0;
  srv.lastPush = null;
  await srv.request('POST', '/api/announcements', { title: 'Library closes early' }, admin.token);
  await open.waitFor((m) => m.type === 'notification' && m.data.title === 'Library closes early');
  await srv.lastPush;
  assert.deepEqual(received.map((r) => r.url), ['/push/amina']);
  open.close();
  await sleep(50);
});

test('a subscription the push service reports as gone is deleted', async () => {
  respondWith = 410;
  await srv.request('POST', '/api/announcements', { title: 'Test' }, admin.token);
  await srv.lastPush;
  respondWith = 201;
  const left = srv.push.subscriptionsFor(null).map((s) => s.endpoint);
  assert.deepEqual(left, []);
});
