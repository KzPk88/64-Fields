const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const MAX = 10;
const ROOM_IDS = ['1', '2', '3', '4'];
const now = () => Date.now();
const cleanName = (n) => String(n || '').trim().slice(0, 16) || 'Gast';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const other = (c) => (c === 'w' ? 'b' : 'w');
const colorName = (c) => (c === 'w' ? 'Weiß' : 'Schwarz');

function newRoom(id) {
  return {
    id, game: new Chess(), seats: { w: null, b: null }, members: {},
    minutes: 10, inc: 0, time: { w: 600000, b: 600000 },
    lastTs: 0, status: 'waiting', result: '', drawOffer: null, winner: null
  };
}
const rooms = {};
ROOM_IDS.forEach((id) => { rooms[id] = newRoom(id); });

function resetGame(r) {
  r.game = new Chess();
  r.time = { w: r.minutes * 60000, b: r.minutes * 60000 };
  r.result = '';
  r.status = 'waiting';
  r.drawOffer = null;
  r.winner = null;
}

function liveTimes(r) {
  const t = { w: r.time.w, b: r.time.b };
  if (r.status === 'playing') {
    const s = r.game.turn();
    t[s] = Math.max(0, t[s] - (now() - r.lastTs));
  }
  return t;
}

const presence = (seat) => (!seat ? 'empty' : seat.sid ? 'online' : 'away');

function snapshot(r) {
  const hist = r.game.history({ verbose: true });
  const last = hist.length ? hist[hist.length - 1] : null;
  const seated = [r.seats.w && r.seats.w.pid, r.seats.b && r.seats.b.pid];
  const spectators = Object.keys(r.members)
    .filter((pid) => !seated.includes(pid))
    .map((pid) => r.members[pid].name);
  return {
    room: r.id, fen: r.game.fen(), turn: r.game.turn(),
    status: r.status, result: r.result, times: liveTimes(r),
    minutes: r.minutes, inc: r.inc,
    history: hist.map((m) => m.san),
    last: last ? { from: last.from, to: last.to } : null,
    names: { w: (r.seats.w && r.seats.w.name) || 'Weiß', b: (r.seats.b && r.seats.b.name) || 'Schwarz' },
    presence: { w: presence(r.seats.w), b: presence(r.seats.b) },
    members: Object.keys(r.members).length, max: MAX, spectators,
    drawOffer: r.drawOffer, winner: r.winner
  };
}

function summary(r) {
  const none = !r.seats.w && !r.seats.b;
  return {
    id: r.id, status: none ? 'free' : r.status,
    white: r.seats.w ? r.seats.w.name : null,
    black: r.seats.b ? r.seats.b.name : null,
    people: Object.keys(r.members).length, max: MAX,
    minutes: r.minutes, inc: r.inc
  };
}

function broadcastLobby() {
  io.emit('lobby', ROOM_IDS.map((id) => summary(rooms[id])));
}

function broadcast(r) {
  io.to('room:' + r.id).emit('state', snapshot(r));
  broadcastLobby();
}

function colorOf(r, pid) {
  if (r.seats.w && r.seats.w.pid === pid) return 'w';
  if (r.seats.b && r.seats.b.pid === pid) return 'b';
  return 's';
}

function startIfReady(r) {
  if (r.status === 'waiting' && r.seats.w && r.seats.b) {
    r.status = 'playing';
    r.lastTs = now();
  }
}

// Spieler, die nicht mehr verbunden sind, geben ihren Platz nach Partieende frei.
function dropAway(r) {
  ['w', 'b'].forEach((c) => {
    const seat = r.seats[c];
    if (seat && !seat.sid) {
      delete r.members[seat.pid];
      r.seats[c] = null;
    }
  });
}

const WEBHOOK = process.env.DISCORD_WEBHOOK;
const pad2 = (n) => String(n).padStart(2, '0');

// Baut Nachricht und PGN-Datei für Discord (nur für Partien mit mindestens einem Zug)
function buildReport(r, text, winner) {
  const hist = r.game.history();
  if (!hist.length) return null;
  const wName = (r.seats.w && r.seats.w.name) || 'Weiß';
  const bName = (r.seats.b && r.seats.b.name) || 'Schwarz';
  const resultTok = winner === 'w' ? '1-0' : winner === 'b' ? '0-1' : winner === 'draw' ? '1/2-1/2' : '*';
  const d = new Date();
  const date = d.getUTCFullYear() + '.' + pad2(d.getUTCMonth() + 1) + '.' + pad2(d.getUTCDate());
  const tag = (k, v) => '[' + k + ' "' + String(v).replace(/["\\]/g, "'") + '"]';
  const moves = r.game.pgn({ max_width: 80, newline_char: '\n' });
  const pgn = [
    tag('Event', 'Schachturnier - Raum ' + r.id),
    tag('Site', 'Schachturnier'),
    tag('Date', date),
    tag('Round', '-'),
    tag('White', wName),
    tag('Black', bName),
    tag('Result', resultTok),
    tag('TimeControl', r.minutes * 60 + (r.inc ? '+' + r.inc : '')),
    tag('Termination', text)
  ].join('\n') + '\n\n' + moves + ' ' + resultTok + '\n';

  const winnerLine = winner === 'w' ? 'Sieger: ' + wName : winner === 'b' ? 'Sieger: ' + bName : 'Unentschieden';
  const content =
    '**Raum ' + r.id + '** – ' + wName + ' (Weiß) gegen ' + bName + ' (Schwarz)\n' +
    text + '\n' + winnerLine + ' · ' + Math.ceil(hist.length / 2) + ' Züge · ' +
    r.minutes + ' Min' + (r.inc ? ' + ' + r.inc + ' Sek' : '');
  const clean = (n) => n.replace(/[^A-Za-z0-9_-]/g, '') || 'Spieler';
  const filename = 'raum' + r.id + '_' + clean(wName) + '-vs-' + clean(bName) + '_' +
    d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + '.pgn';
  return { content, pgn, filename };
}

function sendToDiscord(rep) {
  if (!WEBHOOK || !rep) return;
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ content: rep.content, allowed_mentions: { parse: [] } }));
  form.append('files[0]', new Blob([rep.pgn], { type: 'application/x-chess-pgn' }), rep.filename);
  fetch(WEBHOOK, { method: 'POST', body: form, signal: AbortSignal.timeout(8000) })
    .then((res) => { if (!res.ok) console.log('Discord-Fehler:', res.status); })
    .catch((e) => console.log('Discord nicht erreichbar:', e.message));
}

function finish(r, text, winner) {
  const report = buildReport(r, text, winner);
  r.time = liveTimes(r);
  r.status = 'over';
  r.result = text;
  r.winner = winner || null;
  r.drawOffer = null;
  dropAway(r);
  sendToDiscord(report);
}

function checkEnd(r) {
  const g = r.game;
  if (g.in_checkmate()) finish(r, 'Schachmatt – ' + colorName(other(g.turn())) + ' gewinnt', other(g.turn()));
  else if (g.in_stalemate()) finish(r, 'Remis durch Patt', 'draw');
  else if (g.insufficient_material()) finish(r, 'Remis: zu wenig Material', 'draw');
  else if (g.in_threefold_repetition()) finish(r, 'Remis durch dreifache Stellungswiederholung', 'draw');
  else if (g.in_draw()) finish(r, 'Remis (50-Züge-Regel)', 'draw');
}

function removeFromRoom(socket, voluntary) {
  const r = rooms[socket.data.code];
  if (!r) return;
  const pid = socket.data.pid;
  const m = r.members[pid];
  if (!m || m.sid !== socket.id) return;
  const c = colorOf(r, pid);
  if (c === 's') {
    delete r.members[pid];
  } else if (r.status === 'playing') {
    if (voluntary) {
      finish(r, (r.seats[c].name || colorName(c)) + ' hat den Raum verlassen – ' + colorName(other(c)) + ' gewinnt', other(c));
      r.seats[c] = null;
      delete r.members[pid];
    } else {
      m.sid = null;
      r.seats[c].sid = null; // Verbindung weg: Platz bleibt reserviert, die Uhr läuft weiter
    }
  } else {
    r.seats[c] = null;
    delete r.members[pid];
  }
  broadcast(r);
}

function enter(socket, r, pid, name) {
  if (!r.members[pid] && Object.keys(r.members).length >= MAX) {
    return socket.emit('err', 'Raum ' + r.id + ' ist voll (maximal ' + MAX + ' Personen).');
  }
  if (socket.data.code && socket.data.code !== r.id) {
    removeFromRoom(socket, true);
    socket.leave('room:' + socket.data.code);
  }
  const old = r.members[pid];
  r.members[pid] = { name: name || (old && old.name) || 'Gast', sid: socket.id };
  socket.data.code = r.id;
  socket.data.pid = pid;
  socket.join('room:' + r.id);
  const color = colorOf(r, pid);
  if (color !== 's') {
    r.seats[color].sid = socket.id;
    r.seats[color].name = r.members[pid].name;
  }
  socket.emit('joined', { color, snap: snapshot(r) });
  broadcast(r);
}

io.on('connection', (socket) => {
  socket.emit('lobby', ROOM_IDS.map((id) => summary(rooms[id])));

  socket.on('enter', ({ pid, name, room } = {}) => {
    const r = rooms[String(room)];
    if (!r || !pid) return socket.emit('err', 'Diesen Raum gibt es nicht.');
    enter(socket, r, pid, name ? cleanName(name) : '');
  });

  socket.on('leave', () => {
    removeFromRoom(socket, true);
    if (socket.data.code) {
      socket.leave('room:' + socket.data.code);
      socket.data.code = null;
    }
  });

  socket.on('sit', ({ color, minutes, inc } = {}) => {
    const r = rooms[socket.data.code];
    if (!r) return;
    const pid = socket.data.pid;
    if (colorOf(r, pid) !== 's') return;
    if (r.seats.w && r.seats.b) return socket.emit('notice', 'Beide Plätze sind schon belegt.');
    const bothFree = !r.seats.w && !r.seats.b;
    if (bothFree && minutes !== undefined) {
      r.minutes = clamp(Number(minutes) || 10, 1, 180);
      r.inc = clamp(Number(inc) || 0, 0, 60);
    }
    if (r.status === 'over' || bothFree) resetGame(r);
    let c = color === 'w' || color === 'b' ? color : null;
    if (!c || r.seats[c]) {
      c = bothFree ? (Math.random() < 0.5 ? 'w' : 'b') : (!r.seats.w ? 'w' : 'b');
    }
    const m = r.members[pid];
    r.seats[c] = { pid, name: (m && m.name) || 'Gast', sid: socket.id };
    startIfReady(r);
    socket.emit('joined', { color: c, snap: snapshot(r) });
    broadcast(r);
  });

  socket.on('vacate', () => {
    const r = rooms[socket.data.code];
    if (!r) return;
    const c = colorOf(r, socket.data.pid);
    if (c === 's' || r.status === 'playing') return;
    r.seats[c] = null;
    socket.emit('joined', { color: 's', snap: snapshot(r) });
    broadcast(r);
  });

  socket.on('move', (m) => {
    const r = rooms[socket.data.code];
    if (!r || r.status !== 'playing' || !m) return;
    const side = r.game.turn();
    if (colorOf(r, socket.data.pid) !== side) return;
    const t = liveTimes(r);
    if (t[side] <= 0) return;
    const promotion = typeof m.promotion === 'string' && m.promotion.length === 1 && 'qrbn'.includes(m.promotion) ? m.promotion : 'q';
    let res = null;
    try { res = r.game.move({ from: m.from, to: m.to, promotion }); } catch (e) { res = null; }
    if (!res) return socket.emit('state', snapshot(r));
    r.time[side] = t[side] + r.inc * 1000;
    r.lastTs = now();
    r.drawOffer = null;
    checkEnd(r);
    broadcast(r);
  });

  socket.on('resign', () => {
    const r = rooms[socket.data.code];
    if (!r || r.status !== 'playing') return;
    const c = colorOf(r, socket.data.pid);
    if (c === 's') return;
    finish(r, colorName(c) + ' gibt auf – ' + colorName(other(c)) + ' gewinnt', other(c));
    broadcast(r);
  });

  socket.on('drawOffer', () => {
    const r = rooms[socket.data.code];
    if (!r || r.status !== 'playing' || r.drawOffer) return;
    const c = colorOf(r, socket.data.pid);
    if (c === 's') return;
    r.drawOffer = c;
    broadcast(r);
  });

  socket.on('drawReply', (accept) => {
    const r = rooms[socket.data.code];
    if (!r || r.status !== 'playing' || !r.drawOffer) return;
    const c = colorOf(r, socket.data.pid);
    if (c === 's' || c === r.drawOffer) return;
    if (accept) {
      finish(r, 'Remis durch Einigung', 'draw');
    } else {
      const offerer = r.seats[r.drawOffer];
      r.drawOffer = null;
      if (offerer && offerer.sid) io.to(offerer.sid).emit('notice', 'Dein Remis-Angebot wurde abgelehnt.');
    }
    broadcast(r);
  });

  socket.on('rematch', () => {
    const r = rooms[socket.data.code];
    if (!r || r.status !== 'over') return;
    if (colorOf(r, socket.data.pid) === 's') return;
    if (!r.seats.w || !r.seats.b || !r.seats.w.sid || !r.seats.b.sid) return;
    [r.seats.w, r.seats.b] = [r.seats.b, r.seats.w];
    resetGame(r);
    startIfReady(r);
    ['w', 'b'].forEach((c) => {
      const sock = io.sockets.sockets.get(r.seats[c].sid);
      if (sock) sock.emit('joined', { color: c, snap: snapshot(r) });
    });
    broadcast(r);
  });

  socket.on('disconnect', () => removeFromRoom(socket, false));
});

setInterval(() => {
  for (const r of Object.values(rooms)) {
    if (r.status !== 'playing') continue;
    const s = r.game.turn();
    if (liveTimes(r)[s] <= 0) {
      finish(r, colorName(s) + ' hat keine Zeit mehr – ' + colorName(other(s)) + ' gewinnt', other(s));
      broadcast(r);
    }
  }
}, 500);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Läuft auf http://localhost:' + PORT));
