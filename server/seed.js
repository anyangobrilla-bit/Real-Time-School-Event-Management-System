// Sample events, placed relative to the day the server first starts so the
// calendar always has something current to show.
import { randomUUID } from 'node:crypto';

export function seedData(now = new Date()) {
  const at = (days, hour, minute = 0) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, minute, 0, 0);
    return d.toISOString();
  };
  const plus = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60000).toISOString();
  const stamp = now.toISOString();

  const liveStart = new Date(now.getTime() - 25 * 60000).toISOString();
  const items = [
    {
      title: 'Inter-house Football Final',
      category: 'sports',
      description: 'Lions House against Tigers House for the inter-house cup.',
      location: 'Main Sports Field',
      start: liveStart,
      end: plus(liveStart, 100),
      status: 'live',
      capacity: null,
      live: {
        homeTeam: 'Lions', awayTeam: 'Tigers', homeScore: 1, awayScore: 0, period: 'First half',
        feed: [
          { at: plus(liveStart, 18), text: 'Goal! Lions take the lead with a header from a corner.' },
          { at: plus(liveStart, 2), text: 'Kick-off.' },
        ],
      },
    },
    {
      title: 'Basketball: Eagles vs Falcons',
      category: 'sports',
      description: 'Under-18 league fixture.',
      location: 'Indoor Sports Hall',
      start: at(1, 16),
      end: at(1, 17, 30),
      capacity: 150,
      live: { homeTeam: 'Eagles', awayTeam: 'Falcons', homeScore: 0, awayScore: 0, period: 'Not started', feed: [] },
    },
    {
      title: 'Science and Innovation Fair',
      category: 'academic',
      description: 'Student projects in robotics, agriculture and renewable energy. Parents are welcome.',
      location: 'Library Atrium',
      start: at(2, 9),
      end: at(2, 15),
      capacity: null,
    },
    {
      title: 'Debate Club Championship',
      category: 'club',
      description: 'Final round. Motion: social media does more harm than good to students.',
      location: 'Lecture Theatre 2',
      start: at(3, 14),
      end: at(3, 16),
      capacity: 60,
    },
    {
      title: 'Annual Cultural Day',
      category: 'cultural',
      description: 'Music, dance, poetry and food from the communities represented in the school.',
      location: 'School Assembly Grounds',
      start: at(6, 9),
      end: at(6, 17),
      capacity: 300,
    },
    {
      title: 'Exam Timetable Briefing',
      category: 'academic',
      description: 'Heads of department explain the end-of-term exam timetable and rules.',
      location: 'Main Hall',
      start: at(9, 10),
      end: at(9, 11),
      capacity: null,
    },
    {
      title: 'Athletics Day',
      category: 'sports',
      description: 'Track and field events for all houses.',
      location: 'Main Sports Field',
      start: at(13, 8),
      end: at(13, 16),
      capacity: null,
      live: { homeTeam: 'All houses', awayTeam: '', homeScore: 0, awayScore: 0, period: 'Not started', feed: [] },
    },
  ];

  const events = {};
  const rsvps = {};
  for (const item of items) {
    const id = randomUUID();
    events[id] = {
      id,
      status: 'scheduled',
      live: null,
      reminderSent: false,
      version: 1,
      createdAt: stamp,
      updatedAt: stamp,
      ...item,
    };
    rsvps[id] = {};
  }
  return { events, rsvps };
}
