// JSON-file data store. All state lives in memory and is written to disk
// shortly after each change (write to a temp file, then rename, so a crash
// mid-write never leaves a half-written database).
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const CATEGORIES = ['sports', 'academic', 'cultural', 'club', 'other'];
export const STATUSES = ['scheduled', 'live', 'finished', 'postponed', 'cancelled'];
export const RESPONSES = ['going', 'maybe', 'not_going'];

export class Store {
  // `seed` is a function returning the starting data for a new database.
  constructor(file, seed) {
    this.file = file;
    if (existsSync(file)) {
      this.data = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      this.data = seed ? seed() : { events: {}, rsvps: {} };
      this.flush();
    }
    this.timer = null;
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 50);
  }

  flush() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.file);
  }

  // ---- events ----

  listEvents() {
    return Object.values(this.data.events).sort((a, b) => a.start.localeCompare(b.start));
  }

  getEvent(id) {
    return this.data.events[id] || null;
  }

  createEvent(fields) {
    const now = new Date().toISOString();
    const event = {
      id: randomUUID(),
      title: fields.title,
      category: fields.category,
      description: fields.description || '',
      location: fields.location || '',
      start: fields.start,
      end: fields.end,
      capacity: fields.capacity ?? null,
      status: 'scheduled',
      live: fields.category === 'sports' ? emptyLive(fields) : null,
      reminderSent: false,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.data.events[event.id] = event;
    this.data.rsvps[event.id] = {};
    this.save();
    return event;
  }

  // Optimistic concurrency: the caller states which version it edited.
  // Returns { event } or { conflict: currentEvent }.
  updateEvent(id, fields, expectedVersion) {
    const event = this.getEvent(id);
    if (!event) return null;
    if (expectedVersion !== undefined && expectedVersion !== event.version) {
      return { conflict: event };
    }
    for (const key of ['title', 'category', 'description', 'location', 'start', 'end', 'capacity', 'status']) {
      if (fields[key] !== undefined) event[key] = fields[key];
    }
    if (fields.start !== undefined) event.reminderSent = false;
    if (event.category === 'sports' && !event.live) event.live = emptyLive(event);
    this.#touch(event);
    return { event };
  }

  deleteEvent(id) {
    if (!this.data.events[id]) return false;
    delete this.data.events[id];
    delete this.data.rsvps[id];
    this.save();
    return true;
  }

  // Live match data: score changes, period and a short commentary feed.
  updateLive(id, { homeScore, awayScore, period, note, removeNote, homeTeam, awayTeam }) {
    const event = this.getEvent(id);
    if (!event || !event.live) return null;
    const live = event.live;
    if (homeTeam !== undefined) live.homeTeam = homeTeam;
    if (awayTeam !== undefined) live.awayTeam = awayTeam;
    if (homeScore !== undefined) live.homeScore = Math.max(0, homeScore);
    if (awayScore !== undefined) live.awayScore = Math.max(0, awayScore);
    if (period !== undefined) live.period = period;
    if (note) {
      live.feed.unshift({ at: new Date().toISOString(), text: note });
      live.feed = live.feed.slice(0, 30);
    }
    if (removeNote) live.feed = live.feed.filter((f) => f.at !== removeNote);
    // Moving the match clock on starts the event; a final whistle ends it.
    if (period && /^(full.?time|final)$/i.test(period)) event.status = 'finished';
    else if (event.status === 'scheduled' && period && period !== 'Not started') event.status = 'live';
    this.#touch(event);
    return event;
  }

  // ---- RSVPs ----

  rsvpSummary(eventId) {
    const all = Object.values(this.data.rsvps[eventId] || {});
    const count = (r) => all.filter((x) => x.response === r).length;
    return { going: count('going'), maybe: count('maybe'), not_going: count('not_going') };
  }

  myRsvp(eventId, userId) {
    return this.data.rsvps[eventId]?.[userId]?.response || null;
  }

  // One RSVP per user per event; a second call changes the answer instead of
  // adding a duplicate. "going" is refused when the event is full.
  setRsvp(eventId, user, response) {
    const event = this.getEvent(eventId);
    if (!event) return { error: 'not_found' };
    if (event.status === 'cancelled' || event.status === 'finished') return { error: 'closed' };
    const list = (this.data.rsvps[eventId] ??= {});
    const previous = list[user.id]?.response;
    if (response === 'going' && previous !== 'going' && event.capacity) {
      if (this.rsvpSummary(eventId).going >= event.capacity) return { error: 'full' };
    }
    list[user.id] = { userId: user.id, name: user.name, response, at: new Date().toISOString() };
    this.save();
    return { summary: this.rsvpSummary(eventId) };
  }

  attendees(eventId) {
    return Object.values(this.data.rsvps[eventId] || {}).sort((a, b) => a.name.localeCompare(b.name));
  }

  usersWithResponse(eventId, responses) {
    return Object.values(this.data.rsvps[eventId] || {})
      .filter((r) => responses.includes(r.response))
      .map((r) => r.userId);
  }

  #touch(event) {
    event.version += 1;
    event.updatedAt = new Date().toISOString();
    this.save();
  }
}

function emptyLive(fields) {
  return {
    homeTeam: fields.homeTeam || 'Home',
    awayTeam: fields.awayTeam || 'Away',
    homeScore: 0,
    awayScore: 0,
    period: 'Not started',
    feed: [],
  };
}

export function dataPath(dir) {
  return join(dir, 'db.json');
}
