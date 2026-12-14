# Real-Time School Event Management System

[![Tests](https://github.com/anyangobrilla-bit/Real-Time-School-Event-Management-System/actions/workflows/test.yml/badge.svg)](https://github.com/anyangobrilla-bit/Real-Time-School-Event-Management-System/actions/workflows/test.yml)

A web app for school events that updates live on every open browser and phone. When an administrator changes a score, cancels an event or sends an announcement, every student sees it within a second, with no page refresh. Students whose browser is closed get a push notification instead.

Built with Node.js (HTTP and WebSockets) and Vue.js 3. The server has no npm dependencies: the WebSocket protocol (RFC 6455) and Web Push encryption (RFC 8291) are written with Node's built-in modules.

| Student: live scoreboard | Admin: score controls and commentary |
| --- | --- |
| ![Live scoreboard](docs/screenshots/04-live-scoreboard.png) | ![Admin live controls](docs/screenshots/06-admin-live-controls.png) |
| Student: calendar | Student: events and RSVP |
| ![Calendar](docs/screenshots/02-calendar.png) | ![Events and RSVP](docs/screenshots/03-events-rsvp.png) |
| Admin: attendance | Student: notifications |
| ![Attendance](docs/screenshots/09-admin-attendance.png) | ![Notifications](docs/screenshots/11-student-inbox.png) |

More screenshots, including the phone layout and test results, are in [docs/screenshots](docs/screenshots). The full write-up is in [docs/REPORT.md](docs/REPORT.md) ([PDF](docs/report.pdf)).

## Features

- Calendar: month view coloured by category, a day panel, a subscribable iCalendar feed (`/api/calendar.ics`), and per-event .ics and Google Calendar links.
- Live event status: scheduled, live, finished, postponed or cancelled, changing on every screen at once.
- Live sports: score, period and a commentary feed. Setting a period starts the match and "Full-time" ends it with a final-score notification.
- RSVP: going, maybe or can't go. One answer per student, live counts, capacity limits, and an attendance list for administrators.
- Notifications: in-app pop-ups and an inbox; device alerts when the tab is in the background; web push when the browser is closed; reminders 30 minutes before an event for everyone who said going or maybe.
- Sync across devices: a dropped connection reconnects with backoff and replays only the messages it missed.
- Phones: responsive layout, and the app can be added to the home screen.

## Run it

You need Node.js 22 or later. There is nothing to install.

```bash
git clone https://github.com/anyangobrilla-bit/Real-Time-School-Event-Management-System.git
cd Real-Time-School-Event-Management-System
npm start
```

Open http://localhost:3000. Sign in with any name and student number. For the admin dashboard, tick "Sign in as administrator" and enter the admin key (`admin-demo-key` unless `ADMIN_KEY` is set).

The first start creates sample events in `data/db.json`, including a football match already in progress. Delete the `data` folder to start again.

To see the real-time features, open two windows side by side: an administrator in one and a student in a private window. In the Admin tab, click Open on the football final and press +1 for a team.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket port |
| `ADMIN_KEY` | `admin-demo-key` | Key needed to sign in as an administrator. Change it before real use. |
| `SESSION_SECRET` | generated, saved in `data/.secret` | Signs session tokens. Use the same value on every server instance. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | generated, saved in `data/.vapid.json` | Identify this server to browser push services |
| `VAPID_SUBJECT` | `mailto:events@school.example` | Contact address sent to push services; set it to a real address |
| `DATA_DIR` | `data/` | Where the database and keys are stored |

### Notifications on a closed browser

Web push needs a secure page: `http://localhost` on the computer running the server, or HTTPS anywhere else. A phone opening `http://192.168.x.x:3000` still gets live updates and in-app notifications, but its browser will not allow push. For that, put the server behind HTTPS (for example a reverse proxy or a tunnel).

When a student clicks "Enable device alerts", the browser asks for permission and registers with its push service, and the app sends that subscription to the server. From then on:

- if the student has the app open, notifications arrive over the WebSocket;
- if not, the server encrypts the notification and sends it through the browser's push service, and the service worker shows it.

Each student gets each notification once, by one route or the other.

## How it works

```
Browser / phone (Vue.js)                 Node.js server
------------------------                 ---------------------------------------------
REST calls  (create, edit, RSVP)  ---->  HTTP routes: validate, authorise, save
                                              |
WebSocket   (live updates)        <----  Hub: numbers each message (seq), keeps the
                                         last 500 for replay, drops clients that
                                         stop reading
Service worker (push)             <----  Web push to users with no open connection
                                              |
                                         Store: JSON file, versioned events
                                         Reminders: checked every 30 seconds
```

Changes go through REST, so validation and permissions live in one place. The result of each change is published on the WebSocket channel. Every message has a sequence number. A client that reconnects sends the last number it saw, and the server replays what it missed, or tells it to reload if the gap is older than the history.

Each event has a version number. Saving an out-of-date copy returns `409 Conflict` with the current version, instead of overwriting someone else's change.

Security measures:

- every response carries a Content Security Policy and related headers;
- after 10 failed admin sign-ins, an address is blocked for 15 minutes;
- session tokens are HMAC-signed;
- push payloads are end-to-end encrypted, so the push service cannot read them.

## API

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| POST | `/api/login` | anyone | Returns a signed session token |
| GET | `/api/events` | anyone | All events with RSVP counts (and your own RSVP if signed in) |
| GET | `/api/events/:id` | anyone | One event |
| POST | `/api/events` | admin | Create an event |
| PATCH | `/api/events/:id` | admin | Update fields or status; send `version` to detect conflicts |
| DELETE | `/api/events/:id` | admin | Delete an event |
| POST | `/api/events/:id/live` | admin | Update score, period or teams; add a commentary note (`note`) or remove one (`removeNote`) |
| PUT | `/api/events/:id/rsvp` | signed in | `{ "response": "going" \| "maybe" \| "not_going" }` |
| GET | `/api/events/:id/attendees` | admin | Who responded and how |
| POST | `/api/announcements` | admin | Notify everyone |
| GET | `/api/push/key` | anyone | VAPID public key for subscribing |
| POST | `/api/push/subscribe` | signed in | `{ "subscription": PushSubscription }` |
| POST | `/api/push/unsubscribe` | signed in | `{ "endpoint": "..." }` |
| GET | `/api/calendar.ics` | anyone | iCalendar feed of all events |
| GET | `/api/events/:id/ics` | anyone | One event as an .ics file |
| GET | `/api/health` | anyone | Open connections and current sequence number |

WebSocket: connect to `/ws` and send `{ "type": "hello", "token": "...", "lastSeq": 42 }`. Message types: `welcome`, `event.created`, `event.updated`, `event.deleted`, `rsvp.updated`, `notification`.

## Tests

```bash
npm test
```

31 automated tests, run on every push by GitHub Actions on Node 22 and 24. The integration tests start a real server and connect real WebSocket clients. They cover:

- broadcasts, permissions and validation
- RSVP rules, live scores and commentary
- version conflicts, and replay after reconnecting
- reminders, the iCalendar feed and token signing
- login rate limiting and security headers
- the WebSocket frame encoder and decoder
- web push: encryption checked by decrypting as a browser would, the VAPID signature, and delivery to a stand-in push service, including that only offline users get a push and that expired subscriptions are removed

```bash
npm run loadtest -- --clients 1000 --updates 50
```

The load test starts its own server, opens the given number of WebSocket clients and sends live score updates. It reports delivery rate and latency, measured from the admin's request to each client receiving the update. On a 2-core machine:

| Clients | Updates | Delivered | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 50 | 100% | 11 ms | 23 ms | 30 ms |
| 5,000 | 50 | 100% | 45 ms | 92 ms | 109 ms |

## Project layout

```
server/
  index.js       start-up and configuration
  app.js         HTTP routes, WebSocket handshake, notifications, security headers
  websocket.js   RFC 6455 WebSocket implementation
  webpush.js     VAPID signing and RFC 8291 payload encryption
  hub.js         connected clients, sequence numbers, replay history, heartbeats
  store.js       JSON-file database, RSVP rules, versioning
  auth.js        signed session tokens
  ics.js         iCalendar export
  reminders.js   reminders before events start
  seed.js        sample events
public/
  index.html     Vue template
  app.js         Vue application
  lib/           calendar helpers and the reconnecting WebSocket client
  sw.js          service worker: device notifications and web push
test/            automated tests (node:test)
scripts/         load test
docs/            report and screenshots
```

## Scaling beyond one server

The hub keeps connections in memory, so one process serves its own set of clients. To run several instances behind a load balancer, publish each change to a shared channel (Redis pub/sub or Kafka) and let every instance forward it to its own clients. Session tokens already work on any instance that shares `SESSION_SECRET`. The JSON file would be replaced by PostgreSQL.
