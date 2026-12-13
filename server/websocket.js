// Minimal WebSocket server (RFC 6455) built on Node's http "upgrade" event.
// Supports text frames, fragmentation, ping/pong and close. No extensions.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 1024 * 1024;

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

// Build one unmasked frame (servers never mask).
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Parse as many complete frames as the buffer holds.
// Returns { frames, rest } where rest is the unconsumed tail.
export function decodeFrames(buf) {
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buf.length < pos + 2) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buf.length < pos + 8) break;
      const big = buf.readBigUInt64BE(pos);
      if (big > BigInt(MAX_MESSAGE_BYTES)) throw new Error('frame too large');
      len = Number(big);
      pos += 8;
    }
    if (len > MAX_MESSAGE_BYTES) throw new Error('frame too large');
    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + len) break;
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    } else {
      payload = Buffer.from(payload);
    }
    frames.push({ fin, opcode, masked, payload });
    offset = pos + maskLen + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.open = true;
    this.alive = true;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish());
  }

  send(text) {
    if (!this.open) return false;
    this.socket.write(encodeFrame(OP.TEXT, Buffer.from(text, 'utf8')));
    return true;
  }

  sendJSON(obj) {
    return this.send(JSON.stringify(obj));
  }

  ping() {
    if (!this.open) return;
    this.alive = false;
    this.socket.write(encodeFrame(OP.PING));
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.socket.write(encodeFrame(OP.CLOSE, body));
    this.socket.end();
    this.#finish();
  }

  terminate() {
    this.socket.destroy();
    this.#finish();
  }

  #finish() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let parsed;
    try {
      parsed = decodeFrames(this.buffer);
    } catch {
      this.close(1009, 'message too large');
      return;
    }
    this.buffer = parsed.rest;
    for (const frame of parsed.frames) {
      if (!frame.masked) {
        // Clients must mask every frame (RFC 6455 section 5.1).
        this.close(1002, 'unmasked frame');
        return;
      }
      this.#onFrame(frame);
    }
  }

  #onFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP.PING:
        this.socket.write(encodeFrame(OP.PONG, payload));
        return;
      case OP.PONG:
        this.alive = true;
        return;
      case OP.CLOSE:
        this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
        return;
      case OP.TEXT:
      case OP.BINARY:
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        break;
      case OP.CONT:
        if (this.fragmentOpcode === null) return;
        this.fragments.push(payload);
        break;
      default:
        this.close(1002, 'unknown opcode');
        return;
    }
    if (!fin) return;
    const data = Buffer.concat(this.fragments);
    const wasText = this.fragmentOpcode === OP.TEXT;
    this.fragments = [];
    this.fragmentOpcode = null;
    if (wasText) this.emit('message', data.toString('utf8'));
  }
}

// Complete the HTTP upgrade handshake and wrap the socket.
// Returns null (and rejects the request) if it is not a valid WebSocket upgrade.
export function upgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const isWs = (req.headers.upgrade || '').toLowerCase() === 'websocket';
  if (!isWs || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  return new WebSocketConnection(socket);
}
