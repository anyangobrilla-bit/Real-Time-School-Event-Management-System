// Signed session tokens: base64url(JSON payload) + "." + HMAC-SHA256 signature.
// The server keeps no session table, so any server instance holding the same
// secret can verify a token (useful when running several instances).
import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export class Auth {
  constructor(secret, adminKey) {
    this.secret = secret;
    this.adminKey = adminKey;
  }

  // Students sign in with name + student number; admins also give the admin key.
  login({ name, studentId, adminKey }) {
    name = String(name || '').trim().slice(0, 60);
    studentId = String(studentId || '').trim().slice(0, 30);
    if (!name || !studentId) return { error: 'Name and student or staff number are required.' };
    let role = 'student';
    if (adminKey !== undefined && adminKey !== '') {
      if (!safeEqual(String(adminKey), this.adminKey)) return { error: 'Admin key is incorrect.' };
      role = 'admin';
    }
    const user = { id: userIdFor(studentId), name, role };
    return { user, token: this.sign({ ...user, exp: Date.now() + TOKEN_TTL_MS }) };
  }

  sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.#mac(body)}`;
  }

  verify(token) {
    if (!token || typeof token !== 'string') return null;
    const [body, mac] = token.split('.');
    if (!body || !mac || !safeEqual(mac, this.#mac(body))) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (payload.exp < Date.now()) return null;
      return { id: payload.id, name: payload.name, role: payload.role };
    } catch {
      return null;
    }
  }

  #mac(body) {
    return createHmac('sha256', this.secret).update(body).digest('base64url');
  }
}

// A stable ID derived from the student number, so the same student always
// maps to the same RSVP records.
function userIdFor(studentId) {
  return 'u_' + createHash('sha256').update(studentId.toLowerCase()).digest('hex').slice(0, 16);
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
