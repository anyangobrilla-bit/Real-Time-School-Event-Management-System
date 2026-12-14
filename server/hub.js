// Real-time hub: tracks connected clients, numbers every broadcast with a
// sequence number and keeps a short history so reconnecting clients can
// catch up on exactly what they missed.

const MAX_BUFFERED_BYTES = 1024 * 1024;

export class Hub {
  constructor({ historySize = 500, heartbeatMs = 30000 } = {}) {
    this.clients = new Set();
    this.seq = 0;
    this.history = [];
    this.historySize = historySize;
    this.heartbeat = setInterval(() => this.#checkAlive(), heartbeatMs);
    this.heartbeat.unref();
  }

  add(conn, user) {
    const client = { conn, user };
    this.clients.add(client);
    conn.on('close', () => this.clients.delete(client));
    return client;
  }

  // Send to everyone, or only to clients whose user matches `filter`.
  publish(type, data, { userIds = null } = {}) {
    const msg = { seq: ++this.seq, type, data, at: new Date().toISOString() };
    if (userIds) msg.to = [...userIds];
    this.history.push(msg);
    if (this.history.length > this.historySize) this.history.shift();
    const text = JSON.stringify(msg);
    for (const client of this.clients) {
      if (!this.#wants(client, msg)) continue;
      // A client that has stopped reading (frozen tab, dead network) would make
      // the server buffer messages for it without limit; drop it instead. It
      // reconnects and catches up through replay.
      if (client.conn.socket.writableLength > MAX_BUFFERED_BYTES) {
        client.conn.terminate();
        continue;
      }
      client.conn.send(text);
    }
    return msg;
  }

  // Messages after `lastSeq` for this user, or null if the gap is too old
  // to replay (the client must then reload a full snapshot).
  missedSince(lastSeq, user) {
    if (lastSeq >= this.seq) return [];
    const oldest = this.history.length ? this.history[0].seq : this.seq + 1;
    if (lastSeq < oldest - 1) return null;
    return this.history.filter((m) => m.seq > lastSeq && this.#wants({ user }, m));
  }

  // IDs of signed-in users with at least one open connection.
  connectedUserIds() {
    return new Set([...this.clients].filter((c) => c.user).map((c) => c.user.id));
  }

  stats() {
    return { connections: this.clients.size, seq: this.seq };
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.conn.terminate();
  }

  #wants(client, msg) {
    if (!msg.to) return true;
    return !!client.user && msg.to.includes(client.user.id);
  }

  // Drop connections that did not answer the previous ping.
  #checkAlive() {
    for (const client of this.clients) {
      if (!client.conn.alive) client.conn.terminate();
      else client.conn.ping();
    }
  }
}
