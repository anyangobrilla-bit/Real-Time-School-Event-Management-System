// Sends a reminder to everyone who answered "going" or "maybe" shortly before
// an event starts. Runs on a timer; `tick(now)` is exposed for tests.

export function startReminders({ store, hub, leadMinutes = 30, intervalMs = 30000 }) {
  function tick(now = Date.now()) {
    const sent = [];
    for (const event of store.listEvents()) {
      if (event.reminderSent || event.status !== 'scheduled') continue;
      const startsIn = new Date(event.start).getTime() - now;
      if (startsIn <= 0 || startsIn > leadMinutes * 60000) continue;
      const userIds = store.usersWithResponse(event.id, ['going', 'maybe']);
      event.reminderSent = true;
      store.save();
      if (!userIds.length) continue;
      const minutes = Math.max(1, Math.round(startsIn / 60000));
      hub.publish(
        'notification',
        {
          kind: 'reminder',
          eventId: event.id,
          title: `Starting in ${minutes} min: ${event.title}`,
          body: event.location ? `Venue: ${event.location}` : '',
        },
        { userIds }
      );
      sent.push(event.id);
    }
    return sent;
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { tick, stop: () => clearInterval(timer) };
}
