// Web Push without external packages: VAPID authentication (RFC 8292) and
// message encryption (RFC 8291, "aes128gcm" from RFC 8188), using node:crypto.
// Lets the server alert a phone or laptop even when the browser is closed.
import {
  createECDH, createHmac, createCipheriv, createPrivateKey, createPublicKey,
  randomBytes, sign as cryptoSign, createHash,
} from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(s, 'base64url');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

// ---------- VAPID keys ----------

export function generateVapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

function privateKeyObject(publicKey, privateKey) {
  const pub = fromB64u(publicKey);
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: privateKey },
    format: 'jwk',
  });
}

export function publicKeyObject(publicKey) {
  const pub = fromB64u(publicKey);
  return createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

// Signed JWT telling the push service who is sending (RFC 8292).
export function vapidAuthorization(endpoint, { publicKey, privateKey, subject }, now = Date.now()) {
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  }));
  const unsigned = `${header}.${claims}`;
  const signature = cryptoSign('sha256', Buffer.from(unsigned), {
    key: privateKeyObject(publicKey, privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${publicKey}`;
}

// ---------- payload encryption (RFC 8291) ----------

export function encrypt(payload, { p256dh, auth }, { salt = randomBytes(16), serverKeys = null } = {}) {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  const server = serverKeys || createECDH('prime256v1');
  if (!serverKeys) server.generateKeys();
  const asPublic = server.getPublicKey();
  const ecdhSecret = server.computeSecret(uaPublic);

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  // One record: the payload followed by the 0x02 "last record" delimiter.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// ---------- sending ----------

export class WebPush {
  constructor({ store, keys, subject, ttlSeconds = 24 * 3600 }) {
    this.store = store;
    this.keys = { ...keys, subject };
    this.ttl = ttlSeconds;
    this.store.data.pushSubscriptions ??= {};
  }

  get publicKey() {
    return this.keys.publicKey;
  }

  subscribe(user, subscription) {
    const { endpoint, keys } = subscription || {};
    if (typeof endpoint !== 'string' || !/^https?:\/\//.test(endpoint)) return false;
    if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return false;
    if (fromB64u(keys.p256dh).length !== 65 || fromB64u(keys.auth).length !== 16) return false;
    this.store.data.pushSubscriptions[idFor(endpoint)] = {
      userId: user.id, endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, createdAt: new Date().toISOString(),
    };
    this.store.save();
    return true;
  }

  unsubscribe(endpoint) {
    delete this.store.data.pushSubscriptions[idFor(String(endpoint))];
    this.store.save();
  }

  subscriptionsFor(userIds) {
    const all = Object.values(this.store.data.pushSubscriptions);
    return userIds ? all.filter((s) => userIds.includes(s.userId)) : all;
  }

  // Send one notification to each subscription. Subscriptions the push service
  // reports as gone (404/410) are deleted. Returns the HTTP status per endpoint.
  async send(subscriptions, message) {
    const payload = JSON.stringify(message);
    return Promise.all(subscriptions.map(async (sub) => {
      try {
        const status = await post(sub.endpoint, encrypt(payload, sub.keys), {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          TTL: String(this.ttl),
          Urgency: 'high',
          Authorization: vapidAuthorization(sub.endpoint, this.keys),
        });
        if (status === 404 || status === 410) this.unsubscribe(sub.endpoint);
        return status;
      } catch {
        return 0;
      }
    }));
  }
}

function idFor(endpoint) {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 24);
}

function post(endpoint, body, headers) {
  const url = new URL(endpoint);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { ...headers, 'Content-Length': body.length }, timeout: 10000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
