'use strict';

const net = require('net');
const http = require('http');
const crypto = require('crypto');

// ==================== CONFIG ====================
const HTTP_PORT = parseInt(process.env.PORT || process.env.HTTP_PORT || '8080', 10);
const TCP_PORT = parseInt(process.env.TCP_PORT || '7777', 10);
const ENABLE_TCP = process.env.ENABLE_TCP !== '0' && TCP_PORT > 0;
const HOST = process.env.HOST || '0.0.0.0';

const MAX_ROOMS = parseInt(process.env.MAX_ROOMS || '500', 10);
const MAX_LINE_LEN = 1024;
const MAX_BODY_BYTES = 32768;
const MAX_QUEUE_LEN = 512;
const V2_MAX_PLAYERS_LIMIT = 8;
const ROOM_IDLE_TTL_MS = 20 * 60 * 1000;      // 20 min idle waiting/match
const HTTP_PEER_TIMEOUT_MS = 25 * 1000;       // 25 sec without /api/sync => disconnected
const CLEANUP_INTERVAL_MS = 30 * 1000;

// ==================== ROOM CODE (matches RoomCode.cs exactly) ====================
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeCode(raw) {
  if (!raw) return '';
  return String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function checksum4(data26) {
  const h = (data26 ^ (data26 >>> 4) ^ (data26 >>> 8) ^ (data26 >>> 12) ^ (data26 >>> 16) ^ (data26 >>> 20) ^ (data26 >>> 24)) >>> 0;
  return (h ^ 0xA) & 0xF;
}

function encodeBits(data26) {
  const chk = checksum4(data26);
  let val = (data26 * 16) + chk; // 30 bits fits safely in JS double (53-bit int)
  const chars = new Array(6);
  for (let i = 5; i >= 0; i--) {
    chars[i] = ALPHABET[val % 32];
    val = Math.floor(val / 32);
  }
  return chars.join('');
}

function isValidRoomCode(raw) {
  const code = normalizeCode(raw);
  if (code.length !== 6) return false;
  let val = 0;
  for (let i = 0; i < 6; i++) {
    const idx = ALPHABET.indexOf(code[i]);
    if (idx < 0) return false;
    val = val * 32 + idx;
  }
  const chk = val % 16;
  const data26 = Math.floor(val / 16);
  return chk === checksum4(data26);
}

function generateUniqueRoomCode() {
  // Prefix 11 (2 bits) = relay / UDP-only random space (24 random bits = 16.7M codes) + 4-bit checksum
  for (let attempt = 0; attempt < 100; attempt++) {
    const rand24 = crypto.randomBytes(3).readUIntBE(0, 3) & 0xFFFFFF;
    const data26 = (3 * 16777216) + rand24; // 0b11 << 24 | rand24
    const code = encodeBits(data26);
    if (!rooms.has(code) && !roomsV2.has(code)) return code;
  }
  return null;
}

function sanitizeField(s, fallback) {
  if (!s) return fallback;
  const cleaned = String(s).replace(/[|\r\n]/g, ' ').trim().slice(0, 20);
  return cleaned.length === 0 ? fallback : cleaned;
}

function sanitizeGameTag(s) {
  const cleaned = String(s || 'generic').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
  return cleaned || 'generic';
}

function sanitizeRoomName(s, fallback) {
  if (!s) return fallback;
  const cleaned = String(s).replace(/[|\r\n]/g, ' ').trim().slice(0, 24);
  return cleaned.length === 0 ? fallback : cleaned;
}

function sanitizeRelayLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.replace(/\r/g, '').trim();
  if (!trimmed || trimmed.length > MAX_LINE_LEN) return null;
  // Block spoofing of server-only control frames from clients
  if (
    trimmed.startsWith('RELAY_') ||
    trimmed.startsWith('SYS|') ||
    trimmed.startsWith('REJECT|') ||
    trimmed.startsWith('V2_') ||
    trimmed.startsWith('FROM|')
  ) {
    return null;
  }
  return trimmed;
}

function makeToken() {
  return crypto.randomBytes(16).toString('hex');
}

// ==================== ROOM STATE ====================
/** @type {Map<string, any>} */
const rooms = new Map();
/** @type {Map<string, any>} */
const roomsV2 = new Map();
const startedAt = Date.now();
let totalRoomsCreated = 0;
let totalMessagesRelayed = 0;
let v2PeerSeq = 0;

function createPeer(role, name, transport, socket) {
  return {
    role,                 // 'host' | 'guest'
    name: sanitizeField(name, role === 'host' ? 'Host' : 'Guest'),
    transport,            // 'tcp' | 'http'
    token: makeToken(),
    socket: socket || null,
    queue: [],
    lastSeen: Date.now(),
    alive: true
  };
}

function pushToPeer(peer, line) {
  if (!peer || !peer.alive) return;
  if (peer.transport === 'tcp') {
    if (peer.socket && !peer.socket.destroyed && peer.socket.writable) {
      try {
        peer.socket.write(line + '\n');
      } catch (_) {}
    }
    return;
  }
  // HTTP peer: coalesce stale STATE frames so only newest position is delivered
  if (line.startsWith('STATE|')) {
    for (let i = peer.queue.length - 1; i >= 0; i--) {
      if (peer.queue[i].startsWith('STATE|')) {
        peer.queue.splice(i, 1);
      }
    }
  }
  if (peer.queue.length >= MAX_QUEUE_LEN) {
    peer.queue.shift();
  }
  peer.queue.push(line);
}

function getOtherPeer(room, peer) {
  if (!room || !peer) return null;
  return peer.role === 'host' ? room.guest : room.host;
}

function closePeer(room, peer, reason) {
  if (!peer || !peer.alive) return;
  peer.alive = false;
  if (peer.socket && !peer.socket.destroyed) {
    try { peer.socket.destroy(); } catch (_) {}
  }
  peer.socket = null;

  if (!room) return;
  if (peer.role === 'host') {
    const guest = room.guest;
    room.host = null;
    if (guest && guest.alive) {
      pushToPeer(guest, 'RELAY_PEER_LEFT|' + (reason || 'HOST_LEFT'));
      if (guest.transport === 'tcp' && guest.socket && !guest.socket.destroyed) {
        try { guest.socket.end(); } catch (_) {}
      }
      guest.alive = false;
    }
    rooms.delete(room.code);
  } else {
    room.guest = null;
    const host = room.host;
    if (host && host.alive) {
      pushToPeer(host, 'RELAY_PEER_LEFT|' + (reason || 'GUEST_LEFT'));
    }
    room.lastActivity = Date.now();
  }
}

function createRoom(hostName, eighties, transport, socket) {
  if (rooms.size >= MAX_ROOMS) {
    return { err: 'SERVER_FULL' };
  }
  const code = generateUniqueRoomCode();
  if (!code) {
    return { err: 'SERVER_FULL' };
  }
  const host = createPeer('host', hostName, transport, socket);
  const room = {
    code,
    eighties: eighties === '1' || eighties === true,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    host,
    guest: null
  };
  rooms.set(code, room);
  totalRoomsCreated++;
  return { room, peer: host };
}

function joinRoom(rawCode, guestName, transport, socket) {
  const code = normalizeCode(rawCode);
  if (!isValidRoomCode(code)) {
    return { err: 'INVALID_CODE', status: 400 };
  }
  const room = rooms.get(code);
  if (!room || !room.host || !room.host.alive) {
    return { err: 'NOT_FOUND', status: 404 };
  }
  if (room.guest && room.guest.alive) {
    return { err: 'ROOM_FULL', status: 409 };
  }
  const guest = createPeer('guest', guestName, transport, socket);
  room.guest = guest;
  room.lastActivity = Date.now();

  // Notify both peers using the game's standard handshake messages
  pushToPeer(room.host, 'RELAY_PEER_JOINED|' + guest.name);
  pushToPeer(guest, 'RELAY_JOINED|' + room.code + '|' + room.host.name + '|' + (room.eighties ? '1' : '0'));
  return { room, peer: guest };
}

function relayLine(room, sender, rawLine) {
  const clean = sanitizeRelayLine(rawLine);
  if (!clean) return;
  room.lastActivity = Date.now();
  sender.lastSeen = Date.now();

  if (clean === 'LEAVE') {
    closePeer(room, sender, sender.role === 'host' ? 'HOST_LEFT' : 'GUEST_LEFT');
    return;
  }

  const other = getOtherPeer(room, sender);
  if (other && other.alive) {
    pushToPeer(other, clean);
    totalMessagesRelayed++;
  }
}

// ==================== V2 MULTI-PEER ROOMS (UP TO 8 PLAYERS, PUBLIC & PRIVATE) ====================
function countV2Players() {
  let total = 0;
  for (const r of roomsV2.values()) total += r.peers.size;
  return total;
}

function nextFreeSlot(room) {
  const used = new Set();
  for (const p of room.peers.values()) used.add(p.slot);
  for (let s = 0; s < room.maxPlayers; s++) {
    if (!used.has(s)) return s;
  }
  return -1;
}

function pushToV2Peer(peer, formattedLine, coalescePrefix) {
  if (!peer || !peer.alive) return;
  if (coalescePrefix) {
    for (let i = peer.queue.length - 1; i >= 0; i--) {
      if (peer.queue[i].startsWith(coalescePrefix)) {
        peer.queue.splice(i, 1);
      }
    }
  }
  if (peer.queue.length >= MAX_QUEUE_LEN) {
    // Prefer dropping an older STATE| update rather than a critical event
    let dropped = false;
    for (let i = 0; i < peer.queue.length; i++) {
      if (peer.queue[i].includes('|STATE|')) {
        peer.queue.splice(i, 1);
        dropped = true;
        break;
      }
    }
    if (!dropped) peer.queue.shift();
  }
  peer.queue.push(formattedLine);
}

function broadcastV2(room, senderId, formattedLine, coalescePrefix) {
  if (!room) return;
  for (const p of room.peers.values()) {
    if (!p.alive || p.peerId === senderId) continue;
    pushToV2Peer(p, formattedLine, coalescePrefix);
    totalMessagesRelayed++;
  }
}

function formatV2PeersLine(room) {
  const parts = [];
  for (const p of room.peers.values()) {
    if (!p.alive) continue;
    const safeName = String(p.name || 'Player').replace(/[:,|\r\n]/g, ' ').trim() || 'Player';
    parts.push(`${p.peerId}:${p.slot}:${safeName}:${p.isHost ? '1' : '0'}`);
  }
  return 'V2_PEERS|' + parts.join(',');
}

function getV2HostName(room) {
  for (const p of room.peers.values()) {
    if (p.alive && p.isHost) return p.name;
  }
  for (const p of room.peers.values()) {
    if (p.alive) return p.name;
  }
  return 'Host';
}

function createV2Room(opts) {
  if (rooms.size + roomsV2.size >= MAX_ROOMS) {
    return { err: 'SERVER_FULL', status: 503 };
  }
  const code = generateUniqueRoomCode();
  if (!code) {
    return { err: 'SERVER_FULL', status: 503 };
  }
  const game = sanitizeGameTag(opts.game || 'suminara');
  const isPublic = opts.public === '1' || opts.public === 'true' || opts.public === true;
  const maxRaw = parseInt(opts.maxPlayers || '8', 10);
  const maxPlayers = isNaN(maxRaw) ? V2_MAX_PLAYERS_LIMIT : Math.max(2, Math.min(V2_MAX_PLAYERS_LIMIT, maxRaw));
  const hostName = sanitizeField(opts.name, 'Host');
  const roomName = sanitizeRoomName(opts.roomName, (hostName + ' ' + code).slice(0, 24));

  const peerId = 'P' + (++v2PeerSeq).toString(36).toUpperCase();
  const host = {
    peerId,
    slot: 0,
    name: hostName,
    isHost: true,
    token: makeToken(),
    queue: [],
    lastSeen: Date.now(),
    alive: true
  };
  const room = {
    code,
    game,
    isPublic,
    roomName,
    maxPlayers,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    peers: new Map([[peerId, host]])
  };
  roomsV2.set(code, room);
  totalRoomsCreated++;
  return { room, peer: host };
}

function joinV2Room(opts) {
  const code = normalizeCode(opts.code || '');
  if (!isValidRoomCode(code)) {
    return { err: 'INVALID_CODE', status: 400 };
  }
  const room = roomsV2.get(code);
  if (!room || room.peers.size === 0) {
    return { err: 'NOT_FOUND', status: 404 };
  }
  const reqGame = sanitizeGameTag(opts.game || 'suminara');
  if (room.game !== reqGame) {
    return { err: 'WRONG_GAME', status: 409 };
  }
  if (room.peers.size >= room.maxPlayers) {
    return { err: 'ROOM_FULL', status: 409 };
  }
  const slot = nextFreeSlot(room);
  if (slot < 0) {
    return { err: 'ROOM_FULL', status: 409 };
  }
  const guestName = sanitizeField(opts.name, 'Player');
  const peerId = 'P' + (++v2PeerSeq).toString(36).toUpperCase();
  const peer = {
    peerId,
    slot,
    name: guestName,
    isHost: false,
    token: makeToken(),
    queue: [],
    lastSeen: Date.now(),
    alive: true
  };
  room.peers.set(peerId, peer);
  room.lastActivity = Date.now();

  broadcastV2(room, peerId, `V2_JOINED|${peerId}|${slot}|${guestName}|0`, null);
  return { room, peer };
}

function removeV2Peer(room, peer, reason) {
  if (!room || !peer || !peer.alive) return;
  peer.alive = false;
  room.peers.delete(peer.peerId);
  room.lastActivity = Date.now();

  if (room.peers.size === 0) {
    roomsV2.delete(room.code);
    return;
  }

  broadcastV2(room, null, `V2_LEFT|${peer.peerId}|${reason || 'LEFT'}`, null);

  if (peer.isHost) {
    // Deterministic host migration to lowest occupied slot
    let newHost = null;
    for (const p of room.peers.values()) {
      if (p.alive && (!newHost || p.slot < newHost.slot)) newHost = p;
    }
    if (newHost) {
      newHost.isHost = true;
      broadcastV2(room, null, `V2_HOST|${newHost.peerId}`, null);
    }
  }
}

function relayV2Line(room, sender, rawLine) {
  const clean = sanitizeRelayLine(rawLine);
  if (!clean) return;
  room.lastActivity = Date.now();
  sender.lastSeen = Date.now();

  if (clean === 'LEAVE') {
    removeV2Peer(room, sender, 'LEFT');
    return;
  }

  const framed = `FROM|${sender.peerId}|${clean}`;
  const coalescePrefix = clean.startsWith('STATE|') ? `FROM|${sender.peerId}|STATE|` : null;
  broadcastV2(room, sender.peerId, framed, coalescePrefix);
}

function findV2PeerByToken(room, token) {
  if (!room || !token) return null;
  for (const p of room.peers.values()) {
    if (p.alive && p.token === token) return p;
  }
  return null;
}

// ==================== CLEANUP TIMER ====================
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (!room.host || !room.host.alive) {
      rooms.delete(code);
      continue;
    }
    if (room.host.transport === 'http' && (now - room.host.lastSeen) > HTTP_PEER_TIMEOUT_MS) {
      closePeer(room, room.host, 'TIMEOUT');
      continue;
    }
    if (room.guest && room.guest.alive && room.guest.transport === 'http' && (now - room.guest.lastSeen) > HTTP_PEER_TIMEOUT_MS) {
      closePeer(room, room.guest, 'TIMEOUT');
    }
    if ((now - room.lastActivity) > ROOM_IDLE_TTL_MS) {
      closePeer(room, room.host, 'ROOM_EXPIRED');
    }
  }
  for (const [code, room] of roomsV2.entries()) {
    if (room.peers.size === 0) {
      roomsV2.delete(code);
      continue;
    }
    for (const p of Array.from(room.peers.values())) {
      if (!p.alive || (now - p.lastSeen) > HTTP_PEER_TIMEOUT_MS) {
        removeV2Peer(room, p, 'TIMEOUT');
      }
    }
    if (roomsV2.has(code) && (now - room.lastActivity) > ROOM_IDLE_TTL_MS) {
      roomsV2.delete(code);
    }
  }
}, CLEANUP_INTERVAL_MS).unref();

// ==================== TCP RELAY SERVER ====================
let tcpServer = null;
if (ENABLE_TCP) {
  tcpServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    socket.setTimeout(90 * 1000);

    let buffer = '';
    let boundRoom = null;
    let boundPeer = null;

    socket.on('timeout', () => {
      if (boundRoom && boundPeer) closePeer(boundRoom, boundPeer, 'TIMEOUT');
      else socket.destroy();
    });

    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 8192) {
        socket.write('REJECT|LINE_TOO_LONG\n');
        socket.destroy();
        return;
      }

      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r/g, '');
        buffer = buffer.slice(idx + 1);
        if (!line) continue;

        if (!boundPeer) {
          const p = line.split('|');
          if (p[0] === 'RELAY_CREATE') {
            const name = p[1] || 'Host';
            const eighties = p[2] || '0';
            const res = createRoom(name, eighties, 'tcp', socket);
            if (res.err) {
              socket.write('REJECT|' + res.err + '\n');
              socket.end();
              return;
            }
            boundRoom = res.room;
            boundPeer = res.peer;
            socket.write('RELAY_CREATED|' + boundRoom.code + '\n');
            continue;
          }
          if (p[0] === 'RELAY_JOIN' && p.length >= 2) {
            const res = joinRoom(p[1], p[2] || 'Guest', 'tcp', socket);
            if (res.err) {
              socket.write('REJECT|' + res.err + '\n');
              socket.end();
              return;
            }
            boundRoom = res.room;
            boundPeer = res.peer;
            continue;
          }
          socket.write('REJECT|BAD_HELLO\n');
          socket.end();
          return;
        }

        // Handle relay keepalive locally or forward game PING/PONG to peer
        if (line === 'RELAY_PING') {
          socket.write('RELAY_PONG\n');
          boundPeer.lastSeen = Date.now();
          continue;
        }

        relayLine(boundRoom, boundPeer, line);
      }
    });

    socket.on('error', () => {
      if (boundRoom && boundPeer) closePeer(boundRoom, boundPeer, 'DISCONNECTED');
    });

    socket.on('close', () => {
      if (boundRoom && boundPeer && boundPeer.alive) {
        closePeer(boundRoom, boundPeer, 'DISCONNECTED');
      }
    });
  });

  tcpServer.on('error', (err) => {
    console.error('[TCP] Server error:', err.message);
  });

  tcpServer.listen(TCP_PORT, HOST, () => {
    console.log(`[TCP] Relay listening on ${HOST}:${TCP_PORT}`);
  });
}

// ==================== HTTP/HTTPS REST RELAY SERVER ====================
// Designed for Unity 2018.4 UnityWebRequest (uses Android's native TLS stack on HTTPS!)
// Plain text line protocol avoids JSON dependencies and keeps payloads tiny.
function readBody(req, cb) {
  let bytes = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      cb(new Error('TOO_LARGE'), null);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    cb(null, Buffer.concat(chunks).toString('utf8'));
  });
  req.on('error', (err) => cb(err, null));
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function parseKvHeader(firstLine) {
  const map = {};
  const parts = String(firstLine || '').split('&');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = decodeURIComponent(part.slice(0, eq).trim());
      const v = decodeURIComponent(part.slice(eq + 1).trim());
      map[k] = v;
    }
  }
  return map;
}

const httpServer = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      status: 'ok',
      rooms: rooms.size,
      roomsV2: roomsV2.size,
      playersV2: countV2Players(),
      maxRooms: MAX_ROOMS,
      tcpEnabled: ENABLE_TCP,
      tcpPort: ENABLE_TCP ? TCP_PORT : null,
      httpPort: HTTP_PORT,
      totalRoomsCreated,
      totalMessagesRelayed,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    }));
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/v2/rooms') {
    const qs = (req.url || '').includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
    const q = parseKvHeader(qs);
    const filterGame = q.game ? sanitizeGameTag(q.game) : '';
    const rows = [];
    for (const room of roomsV2.values()) {
      if (!room.isPublic || room.peers.size === 0) continue;
      if (filterGame && room.game !== filterGame) continue;
      const hostName = String(getV2HostName(room)).replace(/[|\r\n]/g, ' ').trim();
      rows.push(`ROOM|${room.code}|${room.roomName}|${room.peers.size}|${room.maxPlayers}|${hostName}`);
    }
    sendText(res, 200, rows.length > 0 ? ('OK\n' + rows.join('\n')) : 'OK');
    return;
  }

  if (req.method === 'GET' && urlPath === '/') {
    sendText(res, 200,
      'Yandere Hide & Seek Relay Server OK\n' +
      'Active rooms: ' + rooms.size + '/' + MAX_ROOMS + '\n' +
      'Active v2 multi-player rooms: ' + roomsV2.size + ' (' + countV2Players() + ' players)\n' +
      'HTTP API: /api/create, /api/join, /api/sync, /api/leave, /health\n' +
      'HTTP API v2: /api/v2/rooms, /api/v2/create, /api/v2/join, /api/v2/sync, /api/v2/leave\n' +
      (ENABLE_TCP ? ('TCP Relay port: ' + TCP_PORT + '\n') : 'TCP Relay: disabled\n')
    );
    return;
  }

  if (req.method !== 'POST') {
    sendText(res, 405, 'ERR|METHOD_NOT_ALLOWED');
    return;
  }

  readBody(req, (err, body) => {
    if (err) {
      sendText(res, 413, 'ERR|BODY_TOO_LARGE');
      return;
    }

    const lines = String(body || '').replace(/\r/g, '').split('\n');
    const hdr = parseKvHeader(lines[0] || '');

    if (urlPath === '/api/create') {
      const created = createRoom(hdr.name || 'Host', hdr.eighties || '0', 'http', null);
      if (created.err) {
        sendText(res, 503, 'ERR|' + created.err);
        return;
      }
      sendText(res, 200, 'OK|' + created.room.code + '|' + created.peer.token);
      return;
    }

    if (urlPath === '/api/join') {
      const joined = joinRoom(hdr.code || '', hdr.name || 'Guest', 'http', null);
      if (joined.err) {
        sendText(res, joined.status || 400, 'ERR|' + joined.err);
        return;
      }
      // Drain initial queued messages immediately so the client gets RELAY_JOINED right away
      const out = joined.peer.queue.splice(0, joined.peer.queue.length);
      const head = 'OK|' + joined.room.code + '|' + joined.peer.token;
      sendText(res, 200, out.length > 0 ? (head + '\n' + out.join('\n')) : head);
      return;
    }

    if (urlPath === '/api/sync') {
      const code = normalizeCode(hdr.code || '');
      const token = hdr.token || '';
      const room = rooms.get(code);
      if (!room) {
        sendText(res, 404, 'ERR|ROOM_CLOSED');
        return;
      }
      let peer = null;
      if (room.host && room.host.alive && room.host.token === token) peer = room.host;
      else if (room.guest && room.guest.alive && room.guest.token === token) peer = room.guest;
      if (!peer) {
        sendText(res, 401, 'ERR|UNAUTHORIZED');
        return;
      }

      peer.lastSeen = Date.now();
      room.lastActivity = Date.now();

      for (let i = 1; i < lines.length; i++) {
        if (lines[i]) relayLine(room, peer, lines[i]);
      }

      if (!peer.alive) {
        sendText(res, 200, 'OK');
        return;
      }

      const out = peer.queue.splice(0, peer.queue.length);
      sendText(res, 200, out.length > 0 ? ('OK\n' + out.join('\n')) : 'OK');
      return;
    }

    if (urlPath === '/api/leave') {
      const code = normalizeCode(hdr.code || '');
      const token = hdr.token || '';
      const room = rooms.get(code);
      if (room) {
        if (room.host && room.host.alive && room.host.token === token) closePeer(room, room.host, 'HOST_LEFT');
        else if (room.guest && room.guest.alive && room.guest.token === token) closePeer(room, room.guest, 'GUEST_LEFT');
      }
      sendText(res, 200, 'OK');
      return;
    }

    // ==================== V2 MULTI-PEER HTTP ENDPOINTS ====================
    if (urlPath === '/api/v2/create') {
      const created = createV2Room(hdr);
      if (created.err) {
        sendText(res, created.status || 503, 'ERR|' + created.err);
        return;
      }
      const r = created.room;
      const p = created.peer;
      sendText(res, 200, `OK|${r.code}|${p.peerId}|${p.slot}|${p.token}|${r.isPublic ? '1' : '0'}|${r.maxPlayers}|${r.roomName}`);
      return;
    }

    if (urlPath === '/api/v2/join') {
      const joined = joinV2Room(hdr);
      if (joined.err) {
        sendText(res, joined.status || 400, 'ERR|' + joined.err);
        return;
      }
      const r = joined.room;
      const p = joined.peer;
      const head = `OK|${r.code}|${p.peerId}|${p.slot}|${p.token}|${r.isPublic ? '1' : '0'}|${r.maxPlayers}|${r.roomName}`;
      sendText(res, 200, head + '\n' + formatV2PeersLine(r));
      return;
    }

    if (urlPath === '/api/v2/sync') {
      const code = normalizeCode(hdr.code || '');
      const token = hdr.token || '';
      const room = roomsV2.get(code);
      if (!room) {
        sendText(res, 404, 'ERR|ROOM_CLOSED');
        return;
      }
      const peer = findV2PeerByToken(room, token);
      if (!peer) {
        sendText(res, 401, 'ERR|UNAUTHORIZED');
        return;
      }
      peer.lastSeen = Date.now();
      room.lastActivity = Date.now();
      for (let i = 1; i < lines.length; i++) {
        if (lines[i]) relayV2Line(room, peer, lines[i]);
      }
      if (!peer.alive) {
        sendText(res, 200, 'OK');
        return;
      }
      const out = peer.queue.splice(0, peer.queue.length);
      sendText(res, 200, out.length > 0 ? ('OK\n' + out.join('\n')) : 'OK');
      return;
    }

    if (urlPath === '/api/v2/leave') {
      const code = normalizeCode(hdr.code || '');
      const token = hdr.token || '';
      const room = roomsV2.get(code);
      if (room) {
        const peer = findV2PeerByToken(room, token);
        if (peer) removeV2Peer(room, peer, 'LEFT');
      }
      sendText(res, 200, 'OK');
      return;
    }

    sendText(res, 404, 'ERR|UNKNOWN_ENDPOINT');
  });
});

httpServer.listen(HTTP_PORT, HOST, () => {
  console.log(`[HTTP] Relay listening on ${HOST}:${HTTP_PORT}`);
});

function shutdown() {
  console.log('Shutting down relay server...');
  if (tcpServer) tcpServer.close();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
