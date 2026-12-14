import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, connect, sleep, sampleEvent, ADMIN_KEY } from './helpers.js';

let srv, admin, amina, brian;

before(async () => {
  srv = await startServer();
  admin = await srv.login('Admin Office', 'STAFF-01', ADMIN_KEY);
  amina = await srv.login('Amina Wanjiru', 'ST1001');
  brian = await srv.login('Brian Otieno', 'ST1002');
});

after(async () => srv.stop());

test('a new event reaches every connected client without a reload', async () => {
  const a = await connect(srv.wsUrl, { token: amina.token });
  const b = await connect(srv.wsUrl, { token: brian.token });
  const res = await srv.request('POST', '/api/events', sampleEvent({ title: 'Prize Giving' }), admin.token);
  assert.equal(res.status, 200);
  const [ma, mb] = await Promise.all([
    a.waitFor((m) => m.type === 'event.created' && m.data.title === 'Prize Giving'),
    b.waitFor((m) => m.type === 'event.created' && m.data.title === 'Prize Giving'),
  ]);
  assert.equal(ma.data.id, res.body.id);
  assert.equal(mb.seq, ma.seq);
  await a.waitFor((m) => m.type === 'notification' && m.data.title === 'New event: Prize Giving');
  a.close();
  b.close();
});

test('only administrators can create or change events', async () => {
  const asStudent = await srv.request('POST', '/api/events', sampleEvent(), amina.token);
  assert.equal(asStudent.status, 403);
  const anonymous = await srv.request('POST', '/api/events', sampleEvent());
  assert.equal(anonymous.status, 401);
  const badKey = await srv.request('POST', '/api/login', { name: 'X', studentId: 'X1', adminKey: 'wrong' });
  assert.equal(badKey.status, 401);
});

test('event input is validated', async () => {
  const noTitle = await srv.request('POST', '/api/events', sampleEvent({ title: '  ' }), admin.token);
  assert.equal(noTitle.status, 400);
  const backwards = sampleEvent();
  [backwards.start, backwards.end] = [backwards.end, backwards.start];
  const r = await srv.request('POST', '/api/events', backwards, admin.token);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /after the start/);
});

test('RSVP: one answer per student, counts broadcast live, capacity enforced', async () => {
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Debate Final', capacity: 1 }), admin.token)).body;
  const watcher = await connect(srv.wsUrl, { token: brian.token });

  const first = await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'going' }, amina.token);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.rsvp, { going: 1, maybe: 0, not_going: 0 });
  const pushed = await watcher.waitFor((m) => m.type === 'rsvp.updated' && m.data.eventId === ev.id);
  assert.equal(pushed.data.rsvp.going, 1);

  // Same student again: the answer is replaced, not duplicated.
  const again = await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'going' }, amina.token);
  assert.equal(again.body.rsvp.going, 1);

  // The only place is taken, so a second student cannot join.
  const full = await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'going' }, brian.token);
  assert.equal(full.status, 409);
  const maybe = await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'maybe' }, brian.token);
  assert.equal(maybe.status, 200);

  const list = (await srv.request('GET', `/api/events/${ev.id}/attendees`, null, admin.token)).body;
  assert.deepEqual(list.map((x) => [x.name, x.response]), [['Amina Wanjiru', 'going'], ['Brian Otieno', 'maybe']]);

  const mine = (await srv.request('GET', `/api/events/${ev.id}`, null, amina.token)).body;
  assert.equal(mine.myRsvp, 'going');
  watcher.close();
});

test('live score updates are pushed and a final whistle finishes the match', async () => {
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Lions vs Tigers', category: 'sports', homeTeam: 'Lions', awayTeam: 'Tigers' }), admin.token)).body;
  const fan = await connect(srv.wsUrl, { token: amina.token });

  await srv.request('POST', `/api/events/${ev.id}/live`, { period: 'First half' }, admin.token);
  const started = await fan.waitFor((m) => m.type === 'event.updated' && m.data.id === ev.id && m.data.status === 'live');
  assert.equal(started.data.live.period, 'First half');
  await fan.waitFor((m) => m.type === 'notification' && m.data.title === 'Live now: Lions vs Tigers');

  await srv.request('POST', `/api/events/${ev.id}/live`, { homeScore: 1, note: 'Goal for Lions' }, admin.token);
  const goal = await fan.waitFor((m) => m.type === 'event.updated' && m.data.live?.homeScore === 1);
  assert.equal(goal.data.live.feed[0].text, 'Goal for Lions');

  await srv.request('POST', `/api/events/${ev.id}/live`, { period: 'Full-time' }, admin.token);
  const done = await fan.waitFor((m) => m.type === 'notification' && m.data.title === 'Finished: Lions vs Tigers');
  assert.equal(done.data.body, 'Final score: Lions 1 - 0 Tigers');
  fan.close();
});

test('stale edits are refused instead of silently overwriting (version check)', async () => {
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Assembly' }), admin.token)).body;
  const ok = await srv.request('PATCH', `/api/events/${ev.id}`, { location: 'Main Hall', version: ev.version }, admin.token);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.version, ev.version + 1);
  // A second admin still holding the old version tries to save.
  const stale = await srv.request('PATCH', `/api/events/${ev.id}`, { location: 'Field', version: ev.version }, admin.token);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.current.location, 'Main Hall');
});

test('a reconnecting client receives exactly the messages it missed', async () => {
  const c1 = await connect(srv.wsUrl, { token: amina.token });
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Choir Practice' }), admin.token)).body;
  const created = await c1.waitFor((m) => m.type === 'event.created' && m.data.id === ev.id);
  const lastSeen = Math.max(...c1.messages.filter((m) => typeof m.seq === 'number' && m.type !== 'welcome').map((m) => m.seq));
  c1.close();
  await sleep(50);

  // Changes happen while the phone is offline.
  await srv.request('PATCH', `/api/events/${ev.id}`, { location: 'Chapel' }, admin.token);
  await srv.request('PATCH', `/api/events/${ev.id}`, { status: 'postponed' }, admin.token);

  const c2 = await connect(srv.wsUrl, { token: amina.token, lastSeq: lastSeen });
  assert.equal(c2.welcome.resync, false);
  await c2.waitFor((m) => m.type === 'notification' && m.data.title === 'Postponed: Choir Practice');
  const replayed = c2.messages.filter((m) => m.type !== 'welcome');
  assert.ok(replayed.every((m) => m.seq > lastSeen), 'nothing old is replayed');
  const seqs = replayed.map((m) => m.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'replay is in order');
  assert.ok(replayed.some((m) => m.type === 'event.updated' && m.data.location === 'Chapel'));
  assert.ok(created.seq <= lastSeen);
  c2.close();
});

test('a client that was away too long is told to reload a snapshot', async () => {
  const small = await startServer({ seed: null });
  small.hub.historySize = 3;
  const adm = await small.login('Admin', 'A1', ADMIN_KEY);
  for (let i = 0; i < 5; i++) await small.request('POST', '/api/events', sampleEvent({ title: `E${i}` }), adm.token);
  const c = await connect(small.wsUrl, { token: adm.token, lastSeq: 1 });
  assert.equal(c.welcome.resync, true);
  c.close();
  await small.stop();
});

test('reminders go only to students who said going or maybe', async () => {
  const soon = new Date(Date.now() + 20 * 60000);
  const ev = (await srv.request('POST', '/api/events', sampleEvent({
    title: 'Chess Club', category: 'club', start: soon.toISOString(), end: new Date(soon.getTime() + 3600000).toISOString(),
  }), admin.token)).body;
  await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'maybe' }, amina.token);
  await srv.request('PUT', `/api/events/${ev.id}/rsvp`, { response: 'not_going' }, brian.token);
  const a = await connect(srv.wsUrl, { token: amina.token });
  const b = await connect(srv.wsUrl, { token: brian.token });

  srv.reminders.tick();
  const r = await a.waitFor((m) => m.type === 'notification' && m.data.kind === 'reminder' && m.data.eventId === ev.id);
  assert.match(r.data.title, /^Starting in \d+ min: Chess Club$/);
  await sleep(100);
  assert.equal(b.messages.filter((m) => m.data?.kind === 'reminder' && m.data.eventId === ev.id).length, 0);

  // Running the check again does not send a second reminder.
  assert.deepEqual(srv.reminders.tick(), []);
  a.close();
  b.close();
});

test('calendar feed is valid iCalendar with one VEVENT per event', async () => {
  const res = await fetch(srv.base + '/api/calendar.ics');
  assert.match(res.headers.get('content-type'), /text\/calendar/);
  const text = await res.text();
  const events = (await srv.request('GET', '/api/events')).body;
  assert.ok(text.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.equal(text.match(/BEGIN:VEVENT/g).length, events.length);
  assert.ok(text.split('\r\n').every((line) => Buffer.byteLength(line) <= 75), 'long lines are folded');
});

test('the health endpoint reports live connections', async () => {
  const c = await connect(srv.wsUrl, {});
  const h = (await srv.request('GET', '/api/health')).body;
  assert.equal(h.ok, true);
  assert.ok(h.connections >= 1);
  c.close();
});

test('an administrator can remove a commentary entry', async () => {
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Netball', category: 'sports' }), admin.token)).body;
  const posted = (await srv.request('POST', `/api/events/${ev.id}/live`, { note: 'Typo here' }, admin.token)).body;
  const at = posted.live.feed[0].at;
  const fan = await connect(srv.wsUrl, { token: amina.token });
  const after = await srv.request('POST', `/api/events/${ev.id}/live`, { removeNote: at }, admin.token);
  assert.equal(after.body.live.feed.length, 0);
  const pushed = await fan.waitFor((m) => m.type === 'event.updated' && m.data.id === ev.id);
  assert.equal(pushed.data.live.feed.length, 0);
  const asStudent = await srv.request('POST', `/api/events/${ev.id}/live`, { removeNote: at }, amina.token);
  assert.equal(asStudent.status, 403);
  fan.close();
});

test('changing only the start time cannot move it past the end', async () => {
  const ev = (await srv.request('POST', '/api/events', sampleEvent({ title: 'Swimming Gala' }), admin.token)).body;
  const late = new Date(Date.parse(ev.end) + 3600000).toISOString();
  const res = await srv.request('PATCH', `/api/events/${ev.id}`, { start: late }, admin.token);
  assert.equal(res.status, 400);
  assert.equal((await srv.request('GET', `/api/events/${ev.id}`)).body.start, ev.start);
});

test('announcements may only point at an event that exists', async () => {
  const res = await srv.request('POST', '/api/announcements', { title: 'See this', eventId: 'no-such-event' }, admin.token);
  assert.equal(res.status, 404);
});

test('responses carry security headers and malformed paths are rejected', async () => {
  const res = await fetch(srv.base + '/');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(srv.base + '/%E0%A4%A')).status, 400);
});

test('repeated wrong admin keys are blocked for a while', async () => {
  const fresh = await startServer();
  for (let i = 0; i < 10; i++) {
    const r = await fresh.request('POST', '/api/login', { name: 'X', studentId: 'X1', adminKey: 'guess' + i });
    assert.equal(r.status, 401);
  }
  const blocked = await fresh.request('POST', '/api/login', { name: 'X', studentId: 'X1', adminKey: ADMIN_KEY });
  assert.equal(blocked.status, 429);
  await fresh.stop();
});
