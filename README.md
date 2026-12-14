# Real-Time School Event Management System

A web app for school events that updates live on every open browser and phone. Students see sports scores change as goals go in, RSVP to events, browse a calendar and get notified when something changes. Administrators create events, run the live scoreboard, see who is coming and send announcements.

Built with Node.js (HTTP + WebSockets) and Vue.js 3. The server has no npm dependencies: the WebSocket protocol (RFC 6455) is implemented in `server/websocket.js`.

## Features

- Calendar: month view with colour-coded categories, a day panel, a subscribable iCalendar feed (`/api/calendar.ics`) and per-event "Add to calendar" and Google Calendar links.
- Live event status: events move through scheduled, live, finished, postponed and cancelled. Sports events carry a live score, the current period and a commentary feed.
- RSVP: going, maybe or can't go. One answer per student, live counts, capacity limits and an attendance list for admins.
- Notifications: in-app toasts and inbox, device notifications through a service worker when the tab is in the background, and automatic reminders 30 minutes before an event for everyone who said going or maybe.
- Sync across web and mobile: every change is pushed over WebSockets. A dropped connection reconnects with backoff and replays only the messages it missed.

## Screenshots

| Student: live scoreboard | Admin: score controls and commentary |
| --- | --- |
| ![Live scoreboard](docs/screenshots/04-live-scoreboard.png) | ![Admin live controls](docs/screenshots/06-admin-live-controls.png) |
| Student: calendar | Student: events and RSVP |
| ![Calendar](docs/screenshots/02-calendar.png) | ![Events and RSVP](docs/screenshots/03-events-rsvp.png) |
| Admin: attendance | Student: notifications |
| ![Attendance](docs/screenshots/09-admin-attendance.png) | ![Notifications](docs/screenshots/11-student-inbox.png) |

More in [docs/screenshots](docs/screenshots), including the phone layout and test results.

## Run it

Requires Node.js 22 or later.

```bash
npm start
```

Open http://localhost:3000. Sign in with any name and student number. To sign in as an administrator, tick "Sign in as administrator" and enter the admin key.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket port |
| `ADMIN_KEY` | `admin-demo-key` | Key needed for an administrator sign-in. Change it before any real use. |
| `SESSION_SECRET` | generated and saved in `data/.secret` | Signs session tokens. Use the same value on every server instance. |
| `DATA_DIR` | `data/` | Where the JSON database is stored |

The first start creates `data/db.json` with sample events (one live football match, upcoming sports, academic, club and cultural events). Delete the file to reset.

To try the real-time features, open the app in two windows (or on a phone on the same network, using the computer's IP address): sign in as an admin in one and as a student in the other, then change a score or create an event.

## Architecture

```
Browser / phone (Vue.js)                 Node.js server
------------------------                 -------------------------------------------
REST calls  (create, edit, RSVP)  ---->  HTTP routes: validate, authorise, save
                                              |
WebSocket   (live updates)        <----  Hub: numbers each message (seq), keeps the
                                         last 500 for replay, sends to all clients
                                         or to chosen users
                                              |
                                         Store: JSON file, versioned events
                                         Reminders: timer, 30 minutes before start
```

Changes go through REST so validation and permissions live in one place. The result of each change is published on the WebSocket channel. Every message has a sequence number; a client that reconnects sends the last number it saw and the server replays what it missed, or tells it to reload a snapshot if the gap is too old.

Edits use optimistic concurrency: each event has a version number, and saving an out-of-date copy returns `409 Conflict` with the current version instead of overwriting someone else's change.

## API

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| POST | `/api/login` | anyone | Returns a signed session token |
| GET | `/api/events` | anyone | All events with RSVP counts (and your own RSVP if signed in) |
| POST | `/api/events` | admin | Create an event |
| PATCH | `/api/events/:id` | admin | Update fields or status; send `version` to detect conflicts |
| DELETE | `/api/events/:id` | admin | Delete an event |
| POST | `/api/events/:id/live` | admin | Update score, period or teams; add a commentary note (`note`) or remove one (`removeNote`) |
| PUT | `/api/events/:id/rsvp` | signed in | `{ "response": "going" \| "maybe" \| "not_going" }` |
| GET | `/api/events/:id/attendees` | admin | Who responded and how |
| POST | `/api/announcements` | admin | Send a notification to everyone |
| GET | `/api/calendar.ics` | anyone | iCalendar feed of all events |
| GET | `/api/events/:id/ics` | anyone | One event as an .ics file |
| GET | `/api/health` | anyone | Open connections and current sequence number |

WebSocket: connect to `/ws` and send `{ "type": "hello", "token": "...", "lastSeq": 42 }`. Message types: `welcome`, `event.created`, `event.updated`, `event.deleted`, `rsvp.updated`, `notification`.

## Tests

```bash
npm test
```

20 automated tests cover the WebSocket frame encoder and decoder, broadcasts to several clients, permissions, validation, RSVP rules, live scores and commentary, version conflicts, replay after reconnect, reminders, the iCalendar feed and token signing.

```bash
npm run loadtest -- --clients 1000 --updates 50
```

The load test starts its own server, opens the given number of WebSocket clients and sends live score updates, then reports delivery rate and latency from the admin's request to each client receiving the update. On a 2-core machine:

| Clients | Updates | Delivered | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 50 | 100% | 11 ms | 23 ms | 30 ms |
| 5,000 | 50 | 100% | 45 ms | 92 ms | 109 ms |

## Project layout

```
server/
  index.js       start-up and configuration
  app.js         HTTP routes, WebSocket handshake, broadcasting
  websocket.js   RFC 6455 WebSocket implementation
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
  sw.js          service worker for device notifications
test/            automated tests (node:test)
scripts/         load test
```

## Scaling beyond one server

The hub keeps connections in memory, so one process serves one set of clients. To run several instances behind a load balancer, publish each change to a shared channel (Redis pub/sub or Kafka) and let every instance forward it to its own clients; session tokens already work on any instance that shares `SESSION_SECRET`. The JSON file would be replaced by PostgreSQL.
