// Browser WebSocket client with automatic reconnection.
// It remembers the last sequence number it applied, so after a dropped
// connection the server can replay only the messages that were missed.

export class RealtimeClient {
  constructor({ url, getToken, onMessage, onStatus, onWelcome }) {
    this.url = url;
    this.getToken = getToken;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onWelcome = onWelcome;
    this.lastSeq = null;
    this.attempt = 0;
    this.ws = null;
    this.stopped = false;
    this.pingTimer = null;

    // Reconnect straight away when the device comes back online or the tab
    // becomes visible again (phones often freeze background tabs).
    window.addEventListener('online', () => this.reconnectNow());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.reconnectNow();
    });
  }

  connect() {
    this.stopped = false;
    this.onStatus(this.attempt ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', token: this.getToken(), lastSeq: this.lastSeq }));
    };

    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'welcome') {
        this.attempt = 0;
        this.onStatus('live');
        const needSnapshot = this.lastSeq === null || msg.resync;
        // After a normal reconnect the missed messages follow this one and
        // move lastSeq forward themselves; after a snapshot we start from now.
        if (needSnapshot) this.lastSeq = msg.seq;
        this.onWelcome({ needSnapshot, user: msg.user });
        this.#startPing();
        return;
      }
      if (msg.type === 'pong') return;
      if (typeof msg.seq === 'number') {
        if (this.lastSeq !== null && msg.seq <= this.lastSeq) return; // already applied
        this.lastSeq = msg.seq;
      }
      this.onMessage(msg);
    };

    ws.onclose = () => {
      clearInterval(this.pingTimer);
      if (this.ws !== ws || this.stopped) return;
      this.onStatus(navigator.onLine ? 'reconnecting' : 'offline');
      // Exponential backoff with jitter: about 1s, 2s, 4s ... capped at 30s.
      const delay = Math.min(30000, 1000 * 2 ** this.attempt) * (0.5 + Math.random() / 2);
      this.attempt++;
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };

    ws.onerror = () => ws.close();
  }

  reconnectNow() {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState <= 1) return;
    clearTimeout(this.retryTimer);
    this.connect();
  }

  // Start over (for example after signing in) with a fresh identity.
  restart() {
    this.stop();
    this.lastSeq = null;
    this.attempt = 0;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
  }

  // Application-level ping keeps proxies from closing an idle connection.
  #startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
    }, 25000);
  }
}
