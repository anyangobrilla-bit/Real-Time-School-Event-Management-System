# Real-Time School Event Management System

The system is a web app for school events that updates live on every open browser and phone. In a load test on a 2-core machine, a score change reached all 5,000 connected clients, with 95% of deliveries arriving within 92 ms.

Students browse a calendar, RSVP to events, follow live sports scores and receive notifications, including web push when their browser is closed. Administrators create and edit events, run the scoreboard, see who is coming and send announcements.

The backend is Node.js with WebSockets; the frontend is Vue.js 3. The server has no npm dependencies, because the WebSocket protocol (RFC 6455) and Web Push encryption (RFC 8291) are written with Node's built-in modules, the WebSocket part in about 200 lines in `server/websocket.js`. Data is kept in a JSON file. The code has 31 automated tests and a load-testing script, and the main features were checked by hand in the browser with an administrator and a student signed in side by side.

## Architecture

Every change goes to the server as an ordinary HTTP request, and the result comes back to every open screen over a WebSocket.

![System architecture: client and server](architecture.svg)

REST handles writes because validation and permissions then live in one place, and a failed request gets a clear error code. The hub only sends out a change after the store has applied it. Reminders publish through the same hub, addressed to chosen students only. When the app is in a background tab, the client hands notifications to the service worker so they appear as device alerts.

| Message | Sent when | Sent to |
| --- | --- | --- |
| `event.created`, `event.updated`, `event.deleted` | An admin creates, edits, changes status, updates a score or deletes | Everyone |
| `rsvp.updated` | Anyone RSVPs or changes their answer (counts only, no names) | Everyone |
| `notification` | New event, status change, announcement | Everyone |
| `notification` (reminder) | 30 minutes before an event | Students who said going or maybe |

The WebSocket server in `server/websocket.js` follows RFC 6455. The handshake hashes the browser's key with a fixed GUID:

```javascript
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}
```

Incoming frames are unmasked with the client's 4-byte key. Frames split across TCP packets are held until complete, and the server answers pings and closes any connection that sends a message over 1 MB. Writing this by hand removed the only external package the server would have needed.

## Features

| Feature | What users see | How it works |
| --- | --- | --- |
| Calendar | Month view with colour-coded categories; click a day to see its events | `monthGrid()` and `eventsByDay()` in `public/lib/calendar.js`; multi-day events show on each day |
| Calendar integration | Subscribe in Google, Outlook or Apple Calendar; per-event .ics and Google Calendar links | `/api/calendar.ics` is an RFC 5545 feed. Each event has a `SEQUENCE` number, so calendar apps pick up edits |
| Live event status | Status badges (scheduled, live, finished, postponed, cancelled) that change without a reload | Each status change is broadcast as `event.updated`, followed by a notification |
| Live sports tracking | Scoreboard with score, period and a commentary feed | Admin score buttons call `POST /api/events/:id/live`. Setting a period starts the match; "Full-time" ends it. Admins see the feed and can remove an entry |
| RSVP | Going, Maybe or Can't go, live counts, places left | One answer per student per event; "going" is refused when the event is full; counts broadcast as `rsvp.updated` |
| Notifications | Toasts, an inbox with unread count, device alerts, reminders 30 minutes before start | Server publishes `notification` messages to everyone, or only to chosen users (reminders) |
| Admin dashboard | Create, edit, delete, set status, run scores, view attendance, send announcements | Admin-only REST routes; the attendance list refreshes when an RSVP arrives |
| Mobile | Same app on phones; can be added to the home screen | Responsive CSS, a web app manifest and a service worker |

### Screens

The student's calendar shows a dot for each event, coloured by category. Choosing a day lists its events, with links to subscribe in a calendar app.

![Student calendar with Sunday 20 December selected](screenshots/02-calendar.png)

The Events tab shows status, live score, RSVP counts and places left. The highlighted button is the student's own answer, and the pop-up confirms the RSVP was saved.

![Events tab with RSVP buttons and counts](screenshots/03-events-rsvp.png)

The Live tab is the scoreboard for matches in progress, with the commentary feed under the score.

![Live scoreboard for the football final](screenshots/04-live-scoreboard.png)

The Admin tab has a form to create events and a table to manage them, with live RSVP counts against capacity.

![Admin dashboard with the create form and events table](screenshots/05-admin-dashboard.png)

Opening an event shows who has responded.

![Attendance list for Annual Cultural Day](screenshots/09-admin-attendance.png)

On a phone the same app stacks into one column, and the header keeps only the icon, connection status, bell and sign-out button.

![Events on a phone](screenshots/12-mobile-events.png)

![Calendar on a phone](screenshots/13-mobile-calendar.png)

The server checks every rule, so a student cannot RSVP to a full event even by calling the API directly. The RSVP rule is short:

```javascript
if (response === 'going' && previous !== 'going' && event.capacity) {
  if (this.rsvpSummary(eventId).going >= event.capacity) return { error: 'full' };
}
list[user.id] = { userId: user.id, name: user.name, response, at: new Date().toISOString() };
```

The answers are stored by user ID, so a second RSVP from the same student replaces the first. Duplicates cannot be stored at all (`server/store.js`).

## Data synchronisation

Three mechanisms keep the web app and phones showing the same data: sequence numbers with replay, version numbers on events, and automatic reconnection.

### Sequence numbers and replay

Every message the server broadcasts gets the next sequence number, and the last 500 are kept in memory. When a phone loses signal and reconnects, it sends the last number it saw. The server replays only what came after it, in order:

```javascript
missedSince(lastSeq, user) {
  if (lastSeq >= this.seq) return [];
  const oldest = this.history.length ? this.history[0].seq : this.seq + 1;
  if (lastSeq < oldest - 1) return null;
  return this.history.filter((m) => m.seq > lastSeq && this.#wants({ user }, m));
}
```

A `null` result means the client was away so long that the history no longer covers the gap (`server/hub.js`). The server then sets `resync: true` in its welcome message and the client reloads a full snapshot over REST. The `#wants` check stops a replay from leaking another student's reminders.

### Version numbers

Each event carries a version that goes up on every change. The client ignores any copy older than the one it holds, so a late message cannot undo a newer score:

```javascript
function upsert(incoming) {
  const current = events[incoming.id];
  if (current && current.version > incoming.version) return;
  events[incoming.id] = { ...incoming, myRsvp: current?.myRsvp ?? incoming.myRsvp ?? null };
}
```

The same number protects admin edits (`public/app.js` and `server/store.js`). If two administrators open the same event and both save, the second save carries an old version. The server answers `409 Conflict` with the current copy, and the form shows the other admin's changes instead of silently overwriting them.

### Reconnection

The browser client (`public/lib/realtime.js`) reconnects after a drop with exponential backoff and jitter: about 1, 2 and 4 seconds, capped at 30. It also reconnects at once when the device comes back online or the tab becomes visible again, since phones freeze background tabs. A dot in the top bar shows Live, Reconnecting or Offline.

```javascript
const delay = Math.min(30000, 1000 * 2 ** this.attempt) * (0.5 + Math.random() / 2);
```

The random part spreads the load. If the Wi-Fi drops for a whole lecture hall, 300 phones do not all reconnect in the same second.

## Scalability

One server process delivered every update to 5,000 open connections, and 99% of deliveries arrived within 109 ms. The load test (`npm run loadtest`) starts the server, opens the clients, then sends 50 live score updates 100 ms apart. It times each update from the moment the admin's request leaves to the moment each client receives it.

| Clients | Updates | Deliveries | p50 | p95 | p99 | Max |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 50 | 50,000 of 50,000 | 11 ms | 23 ms | 30 ms | 41 ms |
| 5,000 | 50 | 250,000 of 250,000 | 45 ms | 92 ms | 109 ms | 130 ms |

![Load test with 1,000 clients](screenshots/load-1000.png)

![Load test with 5,000 clients](screenshots/load-5000.png)

The test machine had 2 CPU cores, and the 5,000 test clients ran on the same machine as the server. A separate server would do at least as well.

Several design choices keep the server light:

- Each message is turned into JSON once, and that one string is written to every socket.
- The server pings every connection every 30 seconds and drops any that did not answer the previous ping. Dead phones do not pile up.
- Clients do no polling. An idle connection costs almost nothing until there is news.
- Session tokens carry their own HMAC-SHA256 signature, so the server keeps no session table. Any server instance with the same `SESSION_SECRET` can check them.

### Scaling out to several servers

The hub keeps its connections in memory, so one process serves its own set of clients. To run several instances behind a load balancer:

1. Each instance publishes changes to a shared channel (Redis pub/sub or Kafka) instead of only its own hub.
2. Every instance subscribes and forwards messages to its own clients.
3. The shared channel issues the sequence numbers, so replay works whichever instance a phone reconnects to.
4. PostgreSQL replaces the JSON file, which only one process can safely write.

The client and the message format do not change.

## Push notifications

Notifications travel on the same WebSocket channel as every other update, so they arrive in under a second.

| Situation | What the user gets |
| --- | --- |
| App open and visible | A toast in the corner and a new item in the bell inbox |
| App open in a background tab or minimised | A device notification through the service worker (`public/sw.js`), once the user has allowed alerts; tapping it brings the app forward. Private (Incognito/InPrivate) windows block these |
| Browser fully closed | A web push notification, encrypted on the server and delivered by the browser's push service (Google, Mozilla, Apple or Microsoft); the service worker shows it |

An announcement arriving in the student's window, followed by the final-score notification:

![Notification pop-ups in the student window](screenshots/10-student-notification-toast.png)

![Notification inbox under the bell](screenshots/11-student-inbox.png)

The server sends seven kinds of notification: a new event, an event going live, finished (with the final score), postponed, cancelled, removed, and announcements written by an administrator. Reminders are different, because they go only to students who said they would come:

```javascript
const userIds = store.usersWithResponse(event.id, ['going', 'maybe']);
hub.publish('notification', {
  kind: 'reminder',
  eventId: event.id,
  title: `Starting in ${minutes} min: ${event.title}`,
}, { userIds });
```

The reminder check runs every 30 seconds and marks each event once reminded, so nobody gets the same reminder twice (`server/reminders.js`). Moving an event's start time clears that mark, so the new time gets its own reminder.

### Web push for closed browsers

When a student clicks "Enable device alerts", the browser asks permission, registers with its push service and returns a subscription. The subscription holds an endpoint URL and two keys, and the app sends it to `POST /api/push/subscribe`. From then on the server checks, for every notification, who has no open WebSocket connection, and sends those students a web push. Students who are online get the WebSocket message instead, so nobody is notified twice.

```javascript
const online = hub.connectedUserIds();
const offline = push.subscriptionsFor(userIds).filter((s) => !online.has(s.userId));
if (offline.length) push.send(offline, { title: data.title, body: data.body, eventId: data.eventId });
```

`server/webpush.js` does the two things a push service requires, using only `node:crypto`. It signs a short-lived token with the server's VAPID key (RFC 8292), so the push service knows who is sending. It encrypts the message for the student's device (RFC 8291), so the push service carries it but cannot read it. The encryption combines an ECDH key exchange on P-256, HKDF key derivation and AES-128-GCM:

```javascript
const ecdhSecret = server.computeSecret(uaPublic);
const prkKey = hmac(authSecret, ecdhSecret);
const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
const prk = hmac(salt, ikm);
const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
```

If the push service answers 404 or 410, the subscription has expired (the student cleared their data or uninstalled the browser), and the server deletes it. Signing out also removes the device's subscription, so a shared computer stops receiving another student's alerts.

Web push only works on a secure page: `localhost` on the server's own computer, or HTTPS. A phone opening the app at the laptop's local IP address over plain HTTP still gets live updates and in-app notifications, but its browser will not allow push until the server is behind HTTPS.

## Security

A review of the code before release added these protections, each with a test:

| Risk | Protection |
| --- | --- |
| Guessing the admin key | After 10 failed admin sign-ins, that address is blocked for 15 minutes (429 Too Many Requests) |
| Script injection and clickjacking | Every response sets a Content Security Policy (scripts only from the server and jsDelivr), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` |
| Forged or edited session tokens | Tokens are HMAC-SHA256 signed; a token with its role changed is rejected |
| Reading notifications in transit | Push messages are end-to-end encrypted; only the student's browser holds the key |
| A frozen client using up server memory | A client with over 1 MB of unread messages is disconnected; it catches up through replay when it reconnects |
| Bad input | Edits that would put an event's end before its start are refused, even when only one of the two times changes; malformed URLs get 400; announcements can only link to events that exist |

The app runs without user accounts in a database: students identify themselves by name and student number, and only the admin key is secret. A real deployment would sign students in through the school's existing system (for example single sign-on). It would also serve everything over HTTPS, which web push needs anyway.

## Testing

All 31 automated tests pass (`npm test`, Node's built-in test runner), including in three time zones (Nairobi, Los Angeles and Auckland). The integration tests start a real server on a random port with an empty database and connect real WebSocket clients to it.

![All 31 automated tests passing](screenshots/tests.png)

GitHub Actions runs the tests and a short load test on Node 22 and 24 for every push, and the README shows the result as a badge.

| Test | What it shows |
| --- | --- |
| New event reaches all clients | Two connected students both receive `event.created` with the same sequence number, and a notification follows |
| Permissions | Students get 403 and anonymous users 401 when creating events; a wrong admin key is refused |
| Validation | Empty titles and events that end before they start are rejected with 400 |
| RSVP rules | Counts are pushed live; a repeat RSVP replaces the first; a full event refuses "going" with 409; the attendance list is correct |
| Live scores | Setting a period makes the match live; goals and commentary are pushed; "Full-time" sends the final score; an admin can remove a commentary entry, and students cannot |
| Version conflict | A save carrying an old version gets 409 and the current copy |
| Replay after reconnect | A client that misses two changes gets exactly those messages, in order, and nothing older |
| Gap too old | A client away longer than the history is told to reload (`resync: true`) |
| Reminders | Only the student who said "maybe" is reminded, the one who said "can't go" is not, and a second check sends nothing |
| Calendar feed | The .ics file has one VEVENT per event and every line is within 75 bytes |
| WebSocket frames | The RFC 6455 handshake example matches; frames of 0 to 200,000 bytes round-trip; split and joined TCP packets are handled |
| Calendar helpers | December 2026 starts on Monday 30 November; multi-day events appear on each day |
| Token signing | A token with its role changed to admin, or signed with another secret, is rejected |

One of the integration tests, showing a client catching up after being offline:

```javascript
const c2 = await connect(srv.wsUrl, { token: amina.token, lastSeq: lastSeen });
assert.equal(c2.welcome.resync, false);
const replayed = c2.messages.filter((m) => m.type !== 'welcome');
assert.ok(replayed.every((m) => m.seq > lastSeen), 'nothing old is replayed');
assert.ok(replayed.some((m) => m.type === 'event.updated' && m.data.location === 'Chapel'));
```

### Browser walkthrough

The app was also run on a Windows laptop with two browser windows side by side: an administrator in one and a student (Amina Wanjiru) in a private window. Every change made by the administrator appeared in the student's window within a second, with no page refresh.

| Check | Action as administrator | Result in the student's window |
| --- | --- | --- |
| Sign-in and live connection | Signed in with the admin key | Admin dashboard loaded with seven sample events; the top bar showed "Live" |
| Live score | Pressed +1 for Lions on the football final | Scoreboard changed to Lions 2–0 Tigers |
| Commentary | Posted "Second goal for Lions, a long shot from outside the box" | The note appeared at the top of the match feed |
| Removing commentary | Removed two copies of the same note | The feed dropped to one copy straight away |
| Announcement | Sent "Assembly moved to 10:00" | The message appeared as a pop-up and in the bell list |
| Ending a match | Set the period to Full-time | "Finished: Inter-house Football Final" arrived with "Final score: Lions 2 - 0 Tigers" |

The screenshots below come from a repeat run of the same steps with fresh sample data, so the score there is one goal further on. The administrator's control panel for the match:

![Admin live score controls](screenshots/06-admin-live-controls.png)

The student's window a moment after the administrator pressed +1 for Lions. The yellow outline marks the card that just changed.

![Student scoreboard updating to 3–0](screenshots/07-student-sees-score.png)

The admin panel after a commentary note was posted, with a Remove button on each entry:

![Admin commentary feed](screenshots/08-admin-commentary-feed.png)

The walkthrough found two usability problems, both fixed and pushed the same day:

1. Clicking Open on an event showed its control panel below the whole events table, out of sight, so it looked as if nothing had happened. Open now scrolls the panel into view.
2. The admin panel did not show the commentary feed, so after posting a note there was no sign it had worked, and the same note was posted three times. The panel now lists the feed with a Remove button on each entry. The Post button is disabled while a note is sending, and the text box clears at once.

The student's device alerts showed "Blocked in browser settings". Chrome and Edge block device notifications in private windows by design. In-app pop-ups and the bell list still worked there, and device alerts need a normal window where the user has allowed notifications.

## Running the project

The app needs Node.js 22 or later and nothing else to install.

```bash
npm start          # http://localhost:3000
npm test           # 31 automated tests
npm run loadtest -- --clients 1000 --updates 50
```

Sign in with any name and student number. For the admin dashboard, tick "Sign in as administrator" and enter the admin key: `admin-demo-key` unless the `ADMIN_KEY` environment variable sets another. The first start creates sample events, including a football match already in progress. In the Admin tab, Open on an event brings up its control panel: status buttons, live score, commentary and attendance.

The quickest way to see the real-time features is two windows side by side, one as an admin and one as a student. A phone on the same Wi-Fi works too, using the computer's IP address instead of localhost. Add a goal or cancel an event in the admin window, and the student window changes at once.

| Path | Contents |
| --- | --- |
| `server/app.js` | HTTP routes, WebSocket handshake and broadcasting |
| `server/websocket.js` | RFC 6455 WebSocket implementation |
| `server/hub.js` | Connected clients, sequence numbers, replay history, heartbeats |
| `server/store.js` | JSON-file database, RSVP rules, versioning |
| `server/auth.js`, `ics.js`, `reminders.js` | Signed tokens, calendar feed, reminders |
| `public/index.html`, `app.js`, `styles.css` | Vue.js interface |
| `public/lib/realtime.js` | Reconnecting WebSocket client |
| `public/lib/calendar.js` | Calendar helpers shared with the tests |
| `test/`, `scripts/loadtest.js` | Automated tests and load test |
