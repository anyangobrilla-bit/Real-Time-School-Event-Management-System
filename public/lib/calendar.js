// Calendar helpers shared by the browser app and the automated tests.

const pad = (n) => String(n).padStart(2, '0');

// Local-time day key, e.g. "2026-12-15".
export function dayKey(dateOrIso) {
  const d = new Date(dateOrIso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Six weeks of days for the month view, starting on Monday.
// month is 0-based (0 = January).
export function monthGrid(year, month, today = new Date()) {
  const first = new Date(year, month, 1);
  const offset = (first.getDay() + 6) % 7; // Monday = 0
  const start = new Date(year, month, 1 - offset);
  const todayKey = dayKey(today);
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const key = dayKey(d);
    cells.push({ key, day: d.getDate(), inMonth: d.getMonth() === month, isToday: key === todayKey });
  }
  return cells;
}

// Map of day key -> events touching that day (multi-day events appear on each day).
export function eventsByDay(events) {
  const map = {};
  for (const e of events) {
    const start = new Date(e.start);
    const end = new Date(Math.max(Date.parse(e.end) - 1, Date.parse(e.start)));
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    while (d <= end) {
      (map[dayKey(d)] ??= []).push(e);
      d.setDate(d.getDate() + 1);
    }
  }
  for (const list of Object.values(map)) list.sort((a, b) => a.start.localeCompare(b.start));
  return map;
}

// Link that opens Google Calendar with the event filled in.
export function googleCalendarUrl(e) {
  const fmt = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: e.title,
    dates: `${fmt(e.start)}/${fmt(e.end)}`,
    details: e.description || '',
    location: e.location || '',
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}
