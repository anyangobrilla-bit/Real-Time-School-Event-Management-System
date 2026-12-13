import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, decodeFrames, acceptKey } from '../server/websocket.js';
import { monthGrid, eventsByDay, googleCalendarUrl } from '../public/lib/calendar.js';
import { Auth } from '../server/auth.js';

// Clients mask their frames; build one the way a browser would.
function clientFrame(text) {
  const payload = Buffer.from(text);
  const frame = encodeFrame(0x1, payload);
  const headerLen = frame.length - payload.length;
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const header = Buffer.from(frame.subarray(0, headerLen));
  header[1] |= 0x80;
  const body = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

test('handshake accept key matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('frames of every length class round-trip', () => {
  for (const size of [0, 5, 125, 126, 65535, 65536, 200000]) {
    const text = 'x'.repeat(size);
    const { frames, rest } = decodeFrames(clientFrame(text));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.toString(), text);
    assert.equal(rest.length, 0);
  }
});

test('a frame split across TCP packets is kept until complete', () => {
  const whole = clientFrame('hello school');
  const part = decodeFrames(whole.subarray(0, 7));
  assert.equal(part.frames.length, 0);
  const done = decodeFrames(Buffer.concat([part.rest, whole.subarray(7)]));
  assert.equal(done.frames[0].payload.toString(), 'hello school');
});

test('two frames in one packet are both read', () => {
  const { frames } = decodeFrames(Buffer.concat([clientFrame('a'), clientFrame('b')]));
  assert.deepEqual(frames.map((f) => f.payload.toString()), ['a', 'b']);
});

test('month grid starts on Monday and covers six weeks', () => {
  const cells = monthGrid(2026, 11, new Date(2026, 11, 15)); // December 2026
  assert.equal(cells.length, 42);
  assert.equal(cells[0].key, '2026-11-30'); // 1 Dec 2026 is a Tuesday
  assert.equal(cells.find((c) => c.isToday).key, '2026-12-15');
  assert.equal(cells.filter((c) => c.inMonth).length, 31);
});

test('multi-day events appear on each day they cover', () => {
  const map = eventsByDay([{ id: '1', start: new Date(2026, 11, 14, 9).toISOString(), end: new Date(2026, 11, 16, 17).toISOString() }]);
  assert.deepEqual(Object.keys(map).sort(), ['2026-12-14', '2026-12-15', '2026-12-16']);
});

test('Google Calendar link carries the event details', () => {
  const url = new URL(googleCalendarUrl({ title: 'Cultural Day', start: '2026-12-15T06:00:00Z', end: '2026-12-15T14:00:00Z', location: 'Grounds' }));
  assert.equal(url.searchParams.get('text'), 'Cultural Day');
  assert.equal(url.searchParams.get('dates'), '20261215T060000Z/20261215T140000Z');
});

test('tokens are rejected if tampered with or signed with another secret', () => {
  const auth = new Auth('secret-a', 'key');
  const { token, user } = auth.login({ name: 'Amina', studentId: 'ST1' });
  assert.deepEqual(auth.verify(token), user);
  const [body] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...user, role: 'admin', exp: Date.now() + 1e6 })).toString('base64url');
  assert.equal(auth.verify(`${forged}.${token.split('.')[1]}`), null);
  assert.equal(new Auth('secret-b', 'key').verify(token), null);
  assert.ok(body.length > 0);
});
