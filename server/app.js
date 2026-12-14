// HTTP + WebSocket application.
// REST handles every change (so it can be validated and authorised in one
// place); the WebSocket channel pushes the result of each change to clients.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { Store, CATEGORIES, STATUSES, RESPONSES, dataPath } from './store.js';
import { Hub } from './hub.js';
import { Auth } from './auth.js';
import { upgrade } from './websocket.js';
import { toICS } from './ics.js';
import { startReminders } from './reminders.js';
import { WebPush } from './webpush.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createApp({ dataDir, seed, publicDir, adminKey, secret, heartbeatMs, reminderIntervalMs, vapid }) {
  const store = new Store(dataPath(dataDir), seed);
  const hub = new Hub({ heartbeatMs });
  const auth = new Auth(secret, adminKey);
  const push = vapid ? new WebPush({ store, keys: vapid, subject: vapid.subject }) : null;

  // A notification goes out on the WebSocket to everyone connected, and as a
  // web push to subscribed devices whose user has no open connection (their
  // browser is closed), so nobody gets it twice.
  function sendNotification(data, { userIds = null } = {}) {
    const msg = hub.publish('notification', data, { userIds });
    if (push) {
      const online = hub.connectedUserIds();
      const offline = push.subscriptionsFor(userIds).filter((s) => !online.has(s.userId));
      if (offline.length) {
        app.lastPush = push.send(offline, { title: data.title, body: data.body, eventId: data.eventId, tag: `n-${msg.seq}` });
      }
    }
    return msg;
  }

  const reminders = startReminders({ store, notify: sendNotification, intervalMs: reminderIntervalMs });
  const loginLimiter = new FailureLimiter({ max: 10, windowMs: 15 * 60000 });

  // What clients see for an event: no internal flags, plus RSVP counts.
  const view = (event, user = null) => {
    const { reminderSent, ...rest } = event;
    const out = { ...rest, rsvp: store.rsvpSummary(event.id) };
    if (user) out.myRsvp = store.myRsvp(event.id, user.id);
    return out;
  };

  const notifyAll = (title, body, extra = {}) =>
    sendNotification({ kind: 'announcement', title, body, ...extra });

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true, ...hub.stats(), events: store.listEvents().length })],

    ['POST', /^\/api\/login$/, async (req) => {
      const ip = req.socket.remoteAddress;
      if (loginLimiter.blocked(ip)) throw new HttpError(429, 'Too many failed sign-in attempts. Try again in 15 minutes.');
      const result = auth.login(await readJSON(req));
      if (result.error) {
        loginLimiter.fail(ip);
        throw new HttpError(401, result.error);
      }
      return result;
    }],

    ['GET', /^\/api\/events$/, (req) => store.listEvents().map((e) => view(e, req.user))],

    ['GET', /^\/api\/events\/([\w-]+)$/, (req, [id]) => view(mustFind(store, id), req.user)],

    ['POST', /^\/api\/events$/, async (req) => {
      requireAdmin(req);
      const fields = validateEvent(await readJSON(req), true);
      const event = store.createEvent(fields);
      hub.publish('event.created', view(event));
      notifyAll(`New event: ${event.title}`, describeWhen(event), { eventId: event.id });
      return view(event, req.user);
    }],

    ['PATCH', /^\/api\/events\/([\w-]+)$/, async (req, [id]) => {
      requireAdmin(req);
      const body = await readJSON(req);
      const existing = mustFind(store, id);
      const before = existing.status;
      const fields = validateEvent(body, false);
      // Changing only one end of the time range must still leave a valid range.
      if ((fields.start ?? existing.start) >= (fields.end ?? existing.end)) {
        throw new HttpError(400, 'End time must be after the start time.');
      }
      const result = store.updateEvent(id, fields, body.version);
      if (result.conflict) {
        throw Object.assign(new HttpError(409, 'This event was changed by someone else. Reload and try again.'), {
          current: view(result.conflict),
        });
      }
      const event = result.event;
      hub.publish('event.updated', view(event));
      if (event.status !== before) announceStatus(event);
      return view(event, req.user);
    }],

    ['DELETE', /^\/api\/events\/([\w-]+)$/, (req, [id]) => {
      requireAdmin(req);
      const event = mustFind(store, id);
      store.deleteEvent(id);
      hub.publish('event.deleted', { id });
      notifyAll(`Removed: ${event.title}`, 'This event has been removed from the calendar.');
      return { ok: true };
    }],

    ['POST', /^\/api\/events\/([\w-]+)\/live$/, async (req, [id]) => {
      requireAdmin(req);
      const body = await readJSON(req);
      const before = mustFind(store, id);
      if (!before.live) throw new HttpError(400, 'Live scores are only kept for sports events.');
      const statusBefore = before.status;
      const fields = {};
      for (const k of ['homeScore', 'awayScore']) {
        if (body[k] !== undefined) fields[k] = toInt(body[k], k, 0, 999);
      }
      for (const k of ['period', 'note', 'removeNote', 'homeTeam', 'awayTeam']) {
        if (body[k] !== undefined) fields[k] = String(body[k]).trim().slice(0, 140);
      }
      const event = store.updateLive(id, fields);
      hub.publish('event.updated', view(event));
      if (event.status !== statusBefore) announceStatus(event);
      return view(event, req.user);
    }],

    ['PUT', /^\/api\/events\/([\w-]+)\/rsvp$/, async (req, [id]) => {
      if (!req.user) throw new HttpError(401, 'Please sign in to RSVP.');
      const { response } = await readJSON(req);
      if (!RESPONSES.includes(response)) throw new HttpError(400, 'Response must be going, maybe or not_going.');
      const result = store.setRsvp(id, req.user, response);
      if (result.error === 'not_found') throw new HttpError(404, 'Event not found.');
      if (result.error === 'closed') throw new HttpError(409, 'RSVPs are closed for this event.');
      if (result.error === 'full') throw new HttpError(409, 'This event is full.');
      hub.publish('rsvp.updated', { eventId: id, rsvp: result.summary });
      return { eventId: id, myRsvp: response, rsvp: result.summary };
    }],

    ['GET', /^\/api\/events\/([\w-]+)\/attendees$/, (req, [id]) => {
      requireAdmin(req);
      mustFind(store, id);
      return store.attendees(id);
    }],

    ['POST', /^\/api\/announcements$/, async (req) => {
      requireAdmin(req);
      const body = await readJSON(req);
      const title = String(body.title || '').trim().slice(0, 100);
      if (!title) throw new HttpError(400, 'An announcement needs a title.');
      if (body.eventId) mustFind(store, String(body.eventId));
      const msg = notifyAll(title, String(body.body || '').trim().slice(0, 300), body.eventId ? { eventId: String(body.eventId) } : {});
      return { ok: true, seq: msg.seq };
    }],

    ['GET', /^\/api\/push\/key$/, () => {
      if (!push) throw new HttpError(404, 'Push notifications are not configured.');
      return { publicKey: push.publicKey };
    }],

    ['POST', /^\/api\/push\/subscribe$/, async (req) => {
      if (!req.user) throw new HttpError(401, 'Please sign in.');
      if (!push) throw new HttpError(404, 'Push notifications are not configured.');
      if (!push.subscribe(req.user, (await readJSON(req)).subscription)) throw new HttpError(400, 'Invalid push subscription.');
      return { ok: true };
    }],

    ['POST', /^\/api\/push\/unsubscribe$/, async (req) => {
      if (!req.user) throw new HttpError(401, 'Please sign in.');
      if (push) push.unsubscribe((await readJSON(req)).endpoint);
      return { ok: true };
    }],

    ['GET', /^\/api\/calendar\.ics$/, (req, _m, res) => sendICS(res, store.listEvents(), 'school-events.ics')],

    ['GET', /^\/api\/events\/([\w-]+)\/ics$/, (req, [id], res) => {
      const event = mustFind(store, id);
      sendICS(res, [event], `${slug(event.title)}.ics`);
    }],
  ];

  function announceStatus(event) {
    const messages = {
      live: [`Live now: ${event.title}`, event.live ? 'Follow the score in the app.' : 'This event has started.'],
      finished: [`Finished: ${event.title}`, event.live ? finalScore(event) : 'This event has ended.'],
      cancelled: [`Cancelled: ${event.title}`, 'This event will not take place.'],
      postponed: [`Postponed: ${event.title}`, 'A new date will be announced.'],
    };
    const msg = messages[event.status];
    if (msg) notifyAll(msg[0], msg[1], { eventId: event.id });
  }

  async function handle(req, res) {
    setSecurityHeaders(res);
    const url = new URL(req.url, 'http://localhost');
    req.user = auth.verify((req.headers.authorization || '').replace(/^Bearer /, ''));
    if (url.pathname.startsWith('/api/')) {
      for (const [method, pattern, fn] of routes) {
        const m = url.pathname.match(pattern);
        if (m && method === req.method) {
          try {
            const result = await fn(req, m.slice(1), res);
            if (!res.writableEnded) sendJSON(res, 200, result);
          } catch (err) {
            const status = err.status || 500;
            if (status === 500) console.error(err);
            sendJSON(res, status, { error: status === 500 ? 'Server error' : err.message, current: err.current });
          }
          return;
        }
      }
      return sendJSON(res, 404, { error: 'Not found' });
    }
    return serveStatic(publicDir, url.pathname, res);
  }

  // WebSocket clients send {type:"hello", token, lastSeq} first. The server
  // replies "welcome", then replays anything missed since lastSeq, or asks the
  // client to resync if the gap is older than the history kept.
  function handleSocket(req, socket) {
    if (new URL(req.url, 'http://localhost').pathname !== '/ws') return socket.destroy();
    const conn = upgrade(req, socket);
    if (!conn) return;
    let joined = false;
    const timeout = setTimeout(() => !joined && conn.close(4000, 'hello expected'), 5000);
    conn.on('message', (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.type === 'hello' && !joined) {
        joined = true;
        clearTimeout(timeout);
        const user = auth.verify(msg.token);
        const missed = typeof msg.lastSeq === 'number' ? hub.missedSince(msg.lastSeq, user) : [];
        hub.add(conn, user);
        conn.sendJSON({ type: 'welcome', seq: hub.seq, user, resync: missed === null });
        for (const m of missed || []) conn.sendJSON(m);
      } else if (msg.type === 'ping') {
        conn.sendJSON({ type: 'pong', t: msg.t });
      }
    });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) sendJSON(res, 500, { error: 'Server error' });
    });
  });
  server.on('upgrade', handleSocket);
  server.on('close', () => {
    hub.close();
    reminders.stop();
    store.flush();
  });

  const app = { server, store, hub, reminders, push, lastPush: null };
  return app;
}

// ---------- helpers ----------

// Counts failed attempts per IP address within a time window.
class FailureLimiter {
  constructor({ max, windowMs }) {
    this.max = max;
    this.windowMs = windowMs;
    this.failures = new Map();
  }
  #recent(key) {
    const now = Date.now();
    const list = (this.failures.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }
  blocked(key) {
    return this.#recent(key).length >= this.max;
  }
  fail(key) {
    this.failures.set(key, [...this.#recent(key), Date.now()]);
  }
}

// Vue is loaded from jsDelivr; everything else comes from this server.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
].join('; ');

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);
}

function validateEvent(body, creating) {
  const out = {};
  const has = (k) => body[k] !== undefined && body[k] !== null;
  if (creating || has('title')) {
    out.title = String(body.title || '').trim().slice(0, 120);
    if (!out.title) throw new HttpError(400, 'Title is required.');
  }
  if (creating || has('category')) {
    if (!CATEGORIES.includes(body.category)) throw new HttpError(400, `Category must be one of: ${CATEGORIES.join(', ')}.`);
    out.category = body.category;
  }
  for (const k of ['start', 'end']) {
    if (creating || has(k)) {
      const t = Date.parse(body[k]);
      if (Number.isNaN(t)) throw new HttpError(400, `${k === 'start' ? 'Start' : 'End'} time is missing or invalid.`);
      out[k] = new Date(t).toISOString();
    }
  }
  if (out.start && out.end && out.end <= out.start) throw new HttpError(400, 'End time must be after the start time.');
  if (has('description')) out.description = String(body.description).slice(0, 2000);
  if (has('location')) out.location = String(body.location).trim().slice(0, 120);
  if (body.capacity === '' || body.capacity === null) out.capacity = null;
  else if (body.capacity !== undefined) out.capacity = toInt(body.capacity, 'capacity', 1, 100000);
  if (has('status')) {
    if (!STATUSES.includes(body.status)) throw new HttpError(400, 'Unknown status.');
    out.status = body.status;
  }
  if (creating) {
    if (has('homeTeam')) out.homeTeam = String(body.homeTeam).trim().slice(0, 60);
    if (has('awayTeam')) out.awayTeam = String(body.awayTeam).trim().slice(0, 60);
  }
  return out;
}

function toInt(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

function requireAdmin(req) {
  if (!req.user) throw new HttpError(401, 'Please sign in.');
  if (req.user.role !== 'admin') throw new HttpError(403, 'Only administrators can do this.');
}

function mustFind(store, id) {
  const event = store.getEvent(id);
  if (!event) throw new HttpError(404, 'Event not found.');
  return event;
}

function describeWhen(event) {
  const d = new Date(event.start);
  const when = d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return event.location ? `${when} at ${event.location}` : when;
}

function finalScore(event) {
  const l = event.live;
  return `Final score: ${l.homeTeam} ${l.homeScore} - ${l.awayScore} ${l.awayTeam}`;
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'event';
}

async function readJSON(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100 * 1024) throw new HttpError(413, 'Request body too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be valid JSON.');
  }
}

function sendJSON(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendICS(res, events, filename) {
  res.writeHead(200, {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': `inline; filename="${filename}"`,
  });
  res.end(toICS(events));
}

async function serveStatic(root, pathname, res) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const rel = normalize(decoded).replace(/^([/\\])+/, '');
  let file = join(root, rel || 'index.html');
  if (!file.startsWith(root + sep) && file !== root) {
    res.writeHead(403).end();
    return;
  }
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    // Unknown paths fall back to the app shell.
    const body = await readFile(join(root, 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    res.end(body);
  }
}
