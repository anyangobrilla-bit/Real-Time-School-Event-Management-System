import { monthGrid, eventsByDay, dayKey, googleCalendarUrl } from './lib/calendar.js';
import { RealtimeClient } from './lib/realtime.js';

const { createApp, ref, reactive, computed, watch, onMounted } = Vue;

const SESSION_KEY = 'school-events.session';
const CATEGORIES = ['sports', 'academic', 'cultural', 'club', 'other'];
const STATUSES = ['scheduled', 'live', 'finished', 'postponed', 'cancelled'];
const PERIODS = ['Not started', 'First half', 'Half-time', 'Second half', 'Quarter 1', 'Quarter 2', 'Quarter 3', 'Quarter 4', 'Extra time', 'Full-time'];

createApp({
  setup() {
    // ---------- session ----------
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    const user = ref(saved?.user || null);
    const token = ref(saved?.token || null);
    const isAdmin = computed(() => user.value?.role === 'admin');
    const login = reactive({ name: '', studentId: '', asAdmin: false, adminKey: '', error: '', busy: false });

    async function api(path, { method = 'GET', body } = {}) {
      const res = await fetch(path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token.value ? { Authorization: `Bearer ${token.value}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && user.value && path !== '/api/login') signOut();
      if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status, data });
      return data;
    }

    async function signIn() {
      login.error = '';
      login.busy = true;
      try {
        const result = await api('/api/login', {
          method: 'POST',
          body: { name: login.name, studentId: login.studentId, adminKey: login.asAdmin ? login.adminKey : undefined },
        });
        user.value = result.user;
        token.value = result.token;
        localStorage.setItem(SESSION_KEY, JSON.stringify(result));
        if (notifPermission.value === 'granted') subscribePush();
        tab.value = isAdmin.value ? 'admin' : 'calendar';
        realtime.restart();
      } catch (err) {
        login.error = err.message;
      } finally {
        login.busy = false;
      }
    }

    function signOut() {
      unsubscribePush(token.value); // stop alerts for this user on this device
      localStorage.removeItem(SESSION_KEY);
      user.value = null;
      token.value = null;
      realtime.stop();
    }

    // ---------- data ----------
    const events = reactive({});
    const flashIds = reactive(new Set());

    async function loadSnapshot() {
      const list = await api('/api/events');
      for (const id of Object.keys(events)) delete events[id];
      for (const e of list) events[e.id] = e;
    }

    // Broadcasts carry no per-user RSVP, so keep ours when merging.
    // Version numbers stop an older copy from overwriting a newer one.
    function upsert(incoming) {
      const current = events[incoming.id];
      if (current && current.version > incoming.version) return;
      events[incoming.id] = { ...incoming, myRsvp: current?.myRsvp ?? incoming.myRsvp ?? null };
      flash(incoming.id);
    }

    function flash(id) {
      flashIds.add(id);
      setTimeout(() => flashIds.delete(id), 1200);
    }

    const sortedEvents = computed(() => Object.values(events).sort((a, b) => a.start.localeCompare(b.start)));
    const liveEvents = computed(() => sortedEvents.value.filter((e) => e.status === 'live'));
    const upcomingSports = computed(() =>
      sortedEvents.value.filter((e) => e.category === 'sports' && e.status === 'scheduled' && Date.parse(e.end) > Date.now()).slice(0, 6)
    );

    // ---------- real-time ----------
    const connection = ref('connecting');
    const connectionText = computed(() => ({
      connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…', offline: 'Offline',
    })[connection.value]);

    const realtime = new RealtimeClient({
      url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
      getToken: () => token.value,
      onStatus: (s) => (connection.value = s),
      onWelcome: ({ needSnapshot, user: who }) => {
        // The server did not accept our token (expired or signed by an old key).
        if (token.value && !who) return signOut();
        if (needSnapshot) loadSnapshot().catch(() => {});
      },
      onMessage: (msg) => {
        switch (msg.type) {
          case 'event.created':
          case 'event.updated':
            upsert(msg.data);
            if (adminSelected.value === msg.data.id) loadAttendees();
            break;
          case 'event.deleted':
            delete events[msg.data.id];
            if (adminSelected.value === msg.data.id) adminSelected.value = null;
            break;
          case 'rsvp.updated':
            if (events[msg.data.eventId]) events[msg.data.eventId].rsvp = msg.data.rsvp;
            if (adminSelected.value === msg.data.eventId) loadAttendees();
            break;
          case 'notification':
            notify({ ...msg.data, seq: msg.seq, at: msg.at });
            break;
        }
      },
    });

    // ---------- notifications ----------
    const toasts = ref([]);
    const inbox = ref([]);
    const unread = ref(0);
    const showInbox = ref(false);
    const notifPermission = ref('Notification' in window ? Notification.permission : 'denied');
    let toastId = 0;

    watch(showInbox, (open) => open && (unread.value = 0));

    function toast(title, body = '', kind = 'info') {
      const id = ++toastId;
      toasts.value.push({ id, title, body, kind });
      setTimeout(() => dismiss(id), 6000);
    }
    function dismiss(id) {
      toasts.value = toasts.value.filter((t) => t.id !== id);
    }

    async function notify(n) {
      inbox.value.unshift(n);
      inbox.value = inbox.value.slice(0, 50);
      if (!showInbox.value) unread.value++;
      toast(n.title, n.body, n.kind === 'reminder' ? 'reminder' : 'info');
      // Device notification when the tab is in the background.
      if (document.hidden && notifPermission.value === 'granted') {
        const reg = await navigator.serviceWorker?.getRegistration();
        const options = { body: n.body, icon: '/icon.svg', tag: `n-${n.seq}`, data: { eventId: n.eventId } };
        if (reg) reg.showNotification(n.title, options);
        else new Notification(n.title, options);
      }
    }

    async function enableNotifications() {
      if (!('Notification' in window)) return toast('This browser does not support notifications.', '', 'error');
      notifPermission.value = await Notification.requestPermission();
      if (notifPermission.value !== 'granted') return;
      const pushed = await subscribePush();
      toast('Device alerts are on', pushed
        ? 'You will be alerted even when the browser is closed.'
        : 'You will be alerted while the app is open in the background.');
    }

    // Web push: register this device with the browser's push service and give
    // the subscription to our server, so alerts arrive with the browser closed.
    // Needs HTTPS (or localhost) and a browser with the Push API.
    async function subscribePush() {
      try {
        if (!('PushManager' in window) || !window.isSecureContext) return false;
        const reg = await navigator.serviceWorker.ready;
        const { publicKey } = await api('/api/push/key');
        const sub = (await reg.pushManager.getSubscription()) ||
          (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) }));
        await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
        return true;
      } catch {
        return false;
      }
    }

    // Called while signing out, so it takes the token before it is cleared.
    async function unsubscribePush(sessionToken) {
      try {
        const reg = await navigator.serviceWorker?.getRegistration();
        const sub = await reg?.pushManager?.getSubscription();
        if (!sub) return;
        await fetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => {});
        await sub.unsubscribe();
      } catch {}
    }

    function base64UrlToBytes(s) {
      const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
      return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    }

    // ---------- calendar ----------
    const now = new Date();
    const cursor = reactive({ year: now.getFullYear(), month: now.getMonth() });
    const selectedDay = ref(dayKey(now));
    const grid = computed(() => monthGrid(cursor.year, cursor.month));
    const byDay = computed(() => eventsByDay(Object.values(events)));
    const monthLabel = computed(() =>
      new Date(cursor.year, cursor.month, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    );
    function moveMonth(step) {
      const d = new Date(cursor.year, cursor.month + step, 1);
      cursor.year = d.getFullYear();
      cursor.month = d.getMonth();
    }
    function goToday() {
      const t = new Date();
      cursor.year = t.getFullYear();
      cursor.month = t.getMonth();
      selectedDay.value = dayKey(t);
    }
    const webcalUrl = computed(() => `webcal://${location.host}/api/calendar.ics`);

    // ---------- events list + RSVP ----------
    const tab = ref(isAdmin.value ? 'admin' : 'calendar');
    const tabs = computed(() => [
      { id: 'calendar', label: 'Calendar' },
      { id: 'events', label: 'Events' },
      { id: 'live', label: 'Live' },
      ...(isAdmin.value ? [{ id: 'admin', label: 'Admin' }] : []),
    ]);
    const filter = ref('all');
    const showPast = ref(false);
    const filteredEvents = computed(() =>
      sortedEvents.value.filter(
        (e) => (filter.value === 'all' || e.category === filter.value) && (showPast.value || Date.parse(e.end) > Date.now() || e.status === 'live')
      )
    );
    const busy = reactive({});
    const rsvpOptions = [
      { value: 'going', label: 'Going' },
      { value: 'maybe', label: 'Maybe' },
      { value: 'not_going', label: "Can't go" },
    ];

    async function rsvp(e, response) {
      busy[e.id] = true;
      try {
        const r = await api(`/api/events/${e.id}/rsvp`, { method: 'PUT', body: { response } });
        events[e.id].myRsvp = r.myRsvp;
        events[e.id].rsvp = r.rsvp;
        toast('RSVP saved', `${e.title}: ${responseText(response)}`);
      } catch (err) {
        toast('Could not save RSVP', err.message, 'error');
      } finally {
        busy[e.id] = false;
      }
    }
    const isFull = (e) => !!e.capacity && e.rsvp.going >= e.capacity;
    const rsvpOpen = (e) => !['cancelled', 'finished'].includes(e.status);
    const spotsLeft = (e) => {
      const left = e.capacity - e.rsvp.going;
      return left > 0 ? `${left} of ${e.capacity} places left` : 'Full';
    };

    function openEvent(id) {
      if (!id || !events[id]) return;
      showInbox.value = false;
      tab.value = 'events';
      showPast.value = true;
      filter.value = 'all';
      setTimeout(() => document.getElementById(`event-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
      flash(id);
    }

    // ---------- admin ----------
    const blankForm = () => ({
      id: null, version: null, title: '', category: 'academic', status: 'scheduled', start: '', end: '',
      location: '', capacity: '', description: '', homeTeam: '', awayTeam: '', error: '',
    });
    const form = reactive(blankForm());
    const resetForm = () => Object.assign(form, blankForm());
    const adminSelected = ref(null);
    const adminEvent = computed(() => events[adminSelected.value] || null);
    const attendees = ref([]);
    const note = ref('');
    const announcement = reactive({ title: '', body: '' });

    async function saveEvent() {
      form.error = '';
      const body = {
        title: form.title,
        category: form.category,
        start: new Date(form.start).toISOString(),
        end: new Date(form.end).toISOString(),
        location: form.location,
        capacity: form.capacity === '' || form.capacity === null ? null : Number(form.capacity),
        description: form.description,
      };
      try {
        if (form.id) {
          const saved = await api(`/api/events/${form.id}`, { method: 'PATCH', body: { ...body, status: form.status, version: form.version } });
          upsert(saved);
          toast('Event updated', saved.title);
        } else {
          const saved = await api('/api/events', { method: 'POST', body: { ...body, homeTeam: form.homeTeam, awayTeam: form.awayTeam } });
          upsert(saved);
          toast('Event created', 'Everyone has been notified.');
        }
        resetForm();
      } catch (err) {
        form.error = err.message;
        if (err.status === 409 && err.data.current) {
          upsert(err.data.current);
          editEvent(err.data.current);
          form.error = 'Someone else changed this event while you were editing. The form now shows their version.';
        }
      }
    }

    function editEvent(e) {
      Object.assign(form, {
        id: e.id, version: e.version, title: e.title, category: e.category, status: e.status,
        start: toLocalInput(e.start), end: toLocalInput(e.end), location: e.location,
        capacity: e.capacity ?? '', description: e.description, error: '',
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    async function deleteEvent(e) {
      if (!confirm(`Delete "${e.title}"? Students who RSVP'd will be notified.`)) return;
      try {
        await api(`/api/events/${e.id}`, { method: 'DELETE' });
        delete events[e.id];
      } catch (err) {
        toast('Could not delete', err.message, 'error');
      }
    }

    // Open an event's control panel (status, live score, attendance) and bring it into view.
    async function selectAdmin(e) {
      adminSelected.value = e.id;
      await Vue.nextTick();
      document.getElementById('admin-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      await loadAttendees();
    }

    async function loadAttendees() {
      if (!adminSelected.value) return;
      try {
        attendees.value = await api(`/api/events/${adminSelected.value}/attendees`);
      } catch {
        attendees.value = [];
      }
    }

    async function setStatus(e, status) {
      try {
        upsert(await api(`/api/events/${e.id}`, { method: 'PATCH', body: { status, version: e.version } }));
      } catch (err) {
        toast('Could not change status', err.message, 'error');
        if (err.data?.current) upsert(err.data.current);
      }
    }

    async function sendLive(e, fields) {
      try {
        upsert(await api(`/api/events/${e.id}/live`, { method: 'POST', body: fields }));
      } catch (err) {
        toast('Could not update score', err.message, 'error');
      }
    }
    const score = (e, side, step) => sendLive(e, { [side]: Math.max(0, e.live[side] + step) });
    // Clear the box at once and block repeat clicks, so one note is posted once.
    const posting = ref(false);
    async function postNote(e) {
      const text = note.value.trim();
      if (!text || posting.value) return;
      posting.value = true;
      note.value = '';
      try {
        await sendLive(e, { note: text });
      } finally {
        posting.value = false;
      }
    }

    async function announce() {
      try {
        await api('/api/announcements', { method: 'POST', body: { ...announcement } });
        announcement.title = '';
        announcement.body = '';
      } catch (err) {
        toast('Could not send', err.message, 'error');
      }
    }

    // ---------- formatting ----------
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).replace('_', ' ');
    const clock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const dateLong = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const dateShort = (iso) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const timeRange = (e) => `${clock(e.start)}–${clock(e.end)}`;
    const dayLabel = (key) => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    const statusText = (e) => (e.status === 'live' ? 'Live now' : cap(e.status));
    const responseText = (r) => ({ going: 'Going', maybe: 'Maybe', not_going: "Can't go" })[r] || r;
    const googleUrl = (e) => googleCalendarUrl(e);
    const nowTick = ref(Date.now());
    setInterval(() => (nowTick.value = Date.now()), 30000);
    function timeAgo(iso) {
      const s = Math.round((nowTick.value - Date.parse(iso)) / 1000);
      if (s < 60) return 'just now';
      if (s < 3600) return `${Math.floor(s / 60)} min ago`;
      if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
      return dateShort(iso);
    }
    function toLocalInput(iso) {
      const d = new Date(iso);
      return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }

    onMounted(() => {
      navigator.serviceWorker?.register('/sw.js').catch(() => {});
      if (user.value) {
        realtime.connect();
        if (notifPermission.value === 'granted') subscribePush();
      }
    });

    return {
      user, isAdmin, login, signIn, signOut,
      connection, connectionText,
      toasts, dismiss, inbox, unread, showInbox, notifPermission, enableNotifications,
      tab, tabs, categories: CATEGORIES, statuses: STATUSES, periods: PERIODS,
      weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      grid, byDay, monthLabel, moveMonth, goToday, selectedDay, webcalUrl,
      sortedEvents, liveEvents, upcomingSports, filteredEvents, filter, showPast, flashIds,
      rsvpOptions, rsvp, busy, isFull, rsvpOpen, spotsLeft, openEvent,
      form, resetForm, saveEvent, editEvent, deleteEvent, selectAdmin, adminSelected, adminEvent,
      attendees, setStatus, score, sendLive, note, posting, postNote, announcement, announce,
      cap, clock, dateLong, dateShort, timeRange, dayLabel, statusText, responseText, googleUrl, timeAgo,
    };
  },
}).mount('#app');
