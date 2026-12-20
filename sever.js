'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,
  pingTimeout: 25000,
});

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (req, res) => res.type('text').send('ok'));

/* =====================================================================
 *  Constantes du jeu
 * ===================================================================== */
const COLOR_NAMES = ['Jaune', 'Bleu', 'Rouge', 'Vert'];
const RING_LEN = 56;
const START_OFFSET = [0, 14, 28, 42];
const TRACK_END = 55;
const STAIR_TOP = TRACK_END + 6;        // 61 = marche 6
const GOAL_OUT = STAIR_TOP + 1;         // 62 = cheval sorti du jeu après un 6 sur la marche 6

const FAST = process.env.PC_FAST === '1';
const DICE_MS = FAST ? 0 : 900;
const NO_MOVE_MS = FAST ? 5 : 1500;
const AUTO_MS = FAST ? 5 : 1600;
const LOBBY_GRACE_MS = 30 * 1000;
const ROOM_IDLE_MS = 5 * 60 * 1000;

/* =====================================================================
 *  Règles : déplacements, captures, victoire
 * ===================================================================== */
const ringIndex = (color, pos) => (START_OFFSET[color] + pos) % RING_LEN;

function computeMove(g, color, h, d) {
  const mine = g.horses[color];
  if (!mine) return null;
  const p = mine[h];
  const path = [];
  let to;

  if (p === -1) {
    if (d !== 6) return null;
    to = 0;
    path.push(0);
  } else if (p >= TRACK_END) {
    if (p >= GOAL_OUT) return null;
    if (p === STAIR_TOP) {
      if (d !== 6) return null;
      to = GOAL_OUT;
      path.push(to);
    } else {
      if (d !== p - TRACK_END + 1) return null;
      to = p + 1;
      path.push(to);
    }
  } else {
    const t = p + d;
    if (t <= TRACK_END) {
      for (let i = p + 1; i <= t; i++) path.push(i);
      to = t;
    } else {
      for (let i = p + 1; i <= TRACK_END; i++) path.push(i);
      to = 2 * TRACK_END - t;
      for (let i = TRACK_END - 1; i >= to; i--) path.push(i);
    }
  }

  if (to !== GOAL_OUT && mine.some((q, i) => i !== h && q === to)) return null;

  const captures = [];
  if (to <= TRACK_END) {
    const target = ringIndex(color, to);
    for (const oc of g.active) {
      if (oc === color) continue;
      const otherHorses = g.horses[oc];
      if (!otherHorses) continue;
      otherHorses.forEach((q, oh) => {
        if (q >= 0 && q <= TRACK_END && ringIndex(oc, q) === target) {
          captures.push({ color: oc, horse: oh });
        }
      });
    }
  }
  return { to, path, captures };
}

const validMoves = (g, color, d) => [0, 1, 2, 3].filter((h) => computeMove(g, color, h, d) !== null);

function chooseAuto(g, color) {
  let best = g.valid[0];
  let bestScore = -1;
  for (const h of g.valid) {
    const m = computeMove(g, color, h, g.dice);
    if (!m) continue;
    const score =
      m.captures.length * 1000 +
      (m.to >= GOAL_OUT ? 800 : m.to > TRACK_END ? 500 : 0) +
      (g.horses[color][h] === -1 ? 300 : 0) +
      m.to;
    if (score > bestScore) {
      bestScore = score;
      best = h;
    }
  }
  return best;
}

function newGame(colors) {
  const horses = [null, null, null, null];
  colors.forEach((c) => { horses[c] = [-1, -1, -1, -1]; });
  return {
    active: colors.slice(),
    horses,
    turn: colors[0],
    phase: 'roll',
    dice: null,
    valid: [],
    over: false,
    ranking: null,
    log: [],
  };
}

function computeRanking(room, winnerColor) {
  const g = room.game;
  const list = room.players
    .filter((p) => p.color !== null)
    .map((p) => {
      const hs = g.horses[p.color];
      return {
        name: p.name,
        color: p.color,
        out: !hs,
        home: hs ? hs.filter((q) => q >= GOAL_OUT).length : 0,
        score: hs ? hs.reduce((s, q) => s + q + 1, 0) : -1,
      };
    });
  list.sort((a, b) => (b.color === winnerColor) - (a.color === winnerColor) || a.out - b.out || b.home - a.home || b.score - a.score);
  return list;
}

/* =====================================================================
 *  Salles et joueurs
 * ===================================================================== */
const rooms = new Map();
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
}

const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
const cleanToken = (t) => (/^[\w-]{8,64}$/.test(String(t || '')) ? String(t) : null);

const playerByColor = (room, c) => room.players.find((p) => p.color === c);
const nameOf = (room, c) => (playerByColor(room, c) || {}).name || COLOR_NAMES[c];
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

function firstFreeColor(room) {
  for (let c = 0; c < 4; c++) if (!room.players.some((p) => p.color === c)) return c;
  return null;
}

function addPlayer(room, name, token) {
  const p = {
    pid: crypto.randomBytes(4).toString('hex'),
    token,
    name,
    color: firstFreeColor(room),
    connected: true,
    socketId: null,
    dropTimer: null,
  };
  room.players.push(p);
  if (!room.hostPid) room.hostPid = p.pid;
  return p;
}

function attach(socket, room, player) {
  if (player.socketId && player.socketId !== socket.id) {
    const old = io.sockets.sockets.get(player.socketId);
    if (old) {
      old.leave(room.code);
      old.data = {};
      old.emit('left');
    }
  }
  clearTimeout(player.dropTimer);
  player.socketId = socket.id;
  player.connected = true;
  socket.data.pid = player.pid;
  socket.data.code = room.code;
  socket.join(room.code);
  socket.emit('session', { pid: player.pid, code: room.code });
}

function ctx(socket) {
  const room = rooms.get(socket.data.code);
  const player = room ? room.players.find((p) => p.pid === socket.data.pid) : null;
  return player ? { room, player } : { room: null, player: null };
}

function sendRoom(room) {
  io.to(room.code).emit('room', {
    code: room.code,
    state: room.state,
    hostPid: room.hostPid,
    players: room.players.map((p) => ({ pid: p.pid, name: p.name, color: p.color, connected: p.connected })),
  });
}

function sendGame(room, event, socket) {
  const g = room.game;
  if (!g) return;
  const payload = {
    snap: {
      horses: g.horses,
      active: g.active,
      turn: g.turn,
      phase: g.phase,
      dice: g.dice,
      valid: g.valid,
      over: g.over,
      ranking: g.ranking,
      log: g.log.slice(-30),
    },
    event: event || null,
  };
  if (socket) socket.emit('game', payload);
  else io.to(room.code).emit('game', payload);
}

function pushGame(room, event) {
  sendGame(room, event);
  scheduleAuto(room);
}

function addLog(room, text) {
  const g = room.game;
  g.log.push(text);
  if (g.log.length > 80) g.log.splice(0, g.log.length - 80);
}

function clearTimers(room) {
  clearTimeout(room.timer);
  clearTimeout(room.autoTimer);
}

function destroyRoom(room) {
  clearTimers(room);
  room.players.forEach((p) => clearTimeout(p.dropTimer));
  rooms.delete(room.code);
}

function removePlayer(room, pid) {
  const idx = room.players.findIndex((p) => p.pid === pid);
  if (idx < 0) return;
  const [p] = room.players.splice(idx, 1);
  clearTimeout(p.dropTimer);
  if (p.socketId) {
    const s = io.sockets.sockets.get(p.socketId);
    if (s) {
      s.leave(room.code);
      s.data = {};
    }
  }
  if (!room.players.length) {
    destroyRoom(room);
    return;
  }
  if (room.hostPid === pid) {
    room.hostPid = (room.players.find((x) => x.connected) || room.players[0]).pid;
  }
  if (room.state === 'playing' && room.game && !room.game.over && p.color !== null) {
    forfeit(room, p.color, p.name);
  }
  sendRoom(room);
}

function forfeit(room, color, name) {
  const g = room.game;
  const idx = g.active.indexOf(color);
  if (idx < 0) return;
  g.horses[color] = null;
  g.active.splice(idx, 1);
  addLog(room, `${name} quitte la partie.`);
  if (g.active.length <= 1) {
    clearTimers(room);
    finish(room, g.active[0], { type: 'over' });
    return;
  }
  if (g.turn === color) {
    clearTimers(room);
    g.turn = g.active[idx % g.active.length];
    g.phase = 'roll';
    g.valid = [];
    g.dice = null;
  }
  pushGame(room, { type: 'turn' });
}

/* =====================================================================
 *  Déroulement d'une partie
 * ===================================================================== */
function startNewGame(room) {
  clearTimers(room);
  const colors = room.players.map((p) => p.color).filter((c) => c !== null).sort((a, b) => a - b);
  room.game = newGame(colors);
  room.state = 'playing';
  addLog(room, `La partie commence ! ${nameOf(room, colors[0])} lance le dé en premier.`);
  sendRoom(room);
  pushGame(room, { type: 'start' });
}

function nextTurn(g) {
  g.turn = g.active[(g.active.indexOf(g.turn) + 1) % g.active.length];
}

function doRoll(room, color) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'roll' || g.turn !== color) return;
  const d = 1 + Math.floor(Math.random() * 6);
  g.dice = d;
  g.valid = validMoves(g, color, d);
  g.phase = g.valid.length ? 'move' : 'nomove';
  addLog(room, `${nameOf(room, color)} lance le dé : ${d}.`);
  if (g.phase === 'nomove') addLog(room, `${nameOf(room, color)} ne peut pas jouer.`);
  pushGame(room, { type: 'roll', color, value: d });
  if (g.phase === 'nomove') {
    clearTimeout(room.timer);
    room.timer = setTimeout(() => endTurn(room), DICE_MS + NO_MOVE_MS);
  }
}

function endTurn(room) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'nomove') return;
  g.phase = 'roll';
  g.valid = [];
  if (g.dice === 6) addLog(room, `${nameOf(room, g.turn)} a fait un 6 : il rejoue.`);
  else nextTurn(g);
  pushGame(room, { type: 'turn' });
}

function doMove(room, color, h) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'move' || g.turn !== color) return;
  h = Number(h);
  if (!Number.isInteger(h) || !g.valid.includes(h)) return;
  const d = g.dice;
  const m = computeMove(g, color, h, d);
  if (!m) return;

  const from = g.horses[color][h];
  g.horses[color][h] = m.to;
  m.captures.forEach((cp) => { g.horses[cp.color][cp.horse] = -1; });

  const who = nameOf(room, color);
  const rebound = from >= 0 && from < TRACK_END && from + d > TRACK_END;
  if (from === -1) addLog(room, `${who} sort un cheval de l'écurie.`);
  else if (m.to >= GOAL_OUT) addLog(room, `${who} fait un 6 et fait sortir un cheval du jeu !`);
  else if (m.to > TRACK_END) addLog(room, `${who} monte à la marche ${m.to - TRACK_END}.`);
  else if (rebound) addLog(room, `${who} atteint l'arrivée, rebondit et recule de ${plural(from + d - TRACK_END, 'case', 'cases')}.`);
  else if (m.to === TRACK_END) addLog(room, `${who} arrive devant son escalier.`);
  else addLog(room, `${who} avance de ${plural(d, 'case', 'cases')}.`);
  m.captures.forEach((cp) => addLog(room, `${who} renvoie un cheval de ${nameOf(room, cp.color)} à l'écurie !`));

  g.phase = 'roll';
  g.valid = [];
  const event = { type: 'move', color, horse: h, from, to: m.to, path: m.path, captures: m.captures, dice: d };

  if (g.horses[color].every((q) => q >= GOAL_OUT)) {
    finish(room, color, event);
    return;
  }
  if (d === 6) addLog(room, `${who} a fait un 6 : il rejoue.`);
  else nextTurn(g);
  pushGame(room, event);
}

function finish(room, winnerColor, event) {
  const g = room.game;
  clearTimers(room);
  g.over = true;
  g.phase = 'over';
  g.valid = [];
  g.ranking = computeRanking(room, winnerColor);
  room.state = 'finished';
  addLog(room, `${nameOf(room, winnerColor)} remporte la partie !`);
  sendRoom(room);
  pushGame(room, event);
}

function scheduleAuto(room) {
  clearTimeout(room.autoTimer);
  const g = room.game;
  if (!g || g.over || room.state !== 'playing') return;
  if (g.phase !== 'roll' && g.phase !== 'move') return;
  const pl = playerByColor(room, g.turn);
  if (!pl || pl.connected) return;
  const turn = g.turn;
  const phase = g.phase;
  room.autoTimer = setTimeout(() => {
    const cur = room.game;
    if (!cur || cur.over || cur.turn !== turn || cur.phase !== phase) return;
    const p2 = playerByColor(room, turn);
    if (!p2 || p2.connected) return;
    if (phase === 'roll') doRoll(room, turn);
    else doMove(room, turn, chooseAuto(cur, turn));
  }, AUTO_MS);
}

/* =====================================================================
 *  Sockets
 * ===================================================================== */
function leaveOtherRooms(token, exceptCode) {
  for (const room of [...rooms.values()]) {
    if (room.code === exceptCode) continue;
    const p = room.players.find((x) => x.token === token);
    if (p) removePlayer(room, p.pid);
  }
}

io.on('connection', (socket) => {
  socket.data = {};
  const fail = (msg) => socket.emit('errorMsg', msg);

  socket.on('rejoin', (data) => {
    try {
      const token = cleanToken(data && data.token);
      if (!token) return socket.emit('noSession');
      for (const room of rooms.values()) {
        const p = room.players.find((x) => x.token === token);
        if (!p) continue;
        attach(socket, room, p);
        sendRoom(room);
        if (room.game) sendGame(room, { type: 'sync' }, socket);
        return;
      }
      socket.emit('noSession');
    } catch (err) {
      console.error('rejoin error:', err);
      socket.emit('noSession');
    }
  });

  socket.on('createRoom', (data) => {
    try {
      const token = cleanToken(data && data.token);
      const name = cleanName(data && data.name);
      if (!token) return fail('Session invalide : recharge la page.');
      if (!name) return fail('Entre un pseudo pour continuer.');
      leaveOtherRooms(token, null);
      const room = { code: makeCode(), players: [], hostPid: null, state: 'lobby', game: null, timer: null, autoTimer: null, emptySince: null };
      rooms.set(room.code, room);
      const p = addPlayer(room, name, token);
      attach(socket, room, p);
      sendRoom(room);
    } catch (err) {
      console.error('createRoom error:', err);
      fail('Impossible de créer la salle.');
    }
  });

  socket.on('joinRoom', (data) => {
    try {
      const token = cleanToken(data && data.token);
      const name = cleanName(data && data.name);
      const code = String((data && data.code) || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      if (!token) return fail('Session invalide : recharge la page.');
      if (!name) return fail('Entre un pseudo pour continuer.');
      if (code.length !== 4) return fail('Le code de la salle comporte 4 lettres.');
      const room = rooms.get(code);
      if (!room) return fail('Salle introuvable. Vérifie le code.');

      let p = room.players.find((x) => x.token === token);
      if (p) {
        attach(socket, room, p);
        sendRoom(room);
        if (room.game) sendGame(room, { type: 'sync' }, socket);
        return;
      }
      if (room.state !== 'lobby') return fail('Cette partie a déjà commencé.');
      if (room.players.length >= 4) return fail('La salle est pleine (4 joueurs maximum).');
      leaveOtherRooms(token, code);
      p = addPlayer(room, name, token);
      attach(socket, room, p);
      sendRoom(room);
    } catch (err) {
      console.error('joinRoom error:', err);
      fail('Impossible de rejoindre la salle.');
    }
  });

  socket.on('chooseColor', (c) => {
    try {
      const { room, player } = ctx(socket);
      if (!room || !player || room.state !== 'lobby') return;
      c = Number(c);
      if (!Number.isInteger(c) || c < 0 || c > 3) return;
      if (room.players.some((p) => p !== player && p.color === c)) return fail('Cette couleur est déjà prise.');
      player.color = c;
      sendRoom(room);
    } catch (err) {
      console.error('chooseColor error:', err);
    }
  });

  socket.on('startGame', () => {
    try {
      const { room, player } = ctx(socket);
      if (!room || !player || room.state !== 'lobby') return;
      if (player.pid !== room.hostPid) return fail("Seul l'hôte peut lancer la partie.");
      if (room.players.length < 2) return fail('Il faut au moins 2 joueurs.');
      startNewGame(room);
    } catch (err) {
      console.error('startGame error:', err);
    }
  });

  socket.on('roll', () => {
    try {
      const { room, player } = ctx(socket);
      if (room && room.game && player && player.color !== null) doRoll(room, player.color);
    } catch (err) {
      console.error('roll error:', err);
    }
  });

  socket.on('move', (data) => {
    try {
      const { room, player } = ctx(socket);
      if (room && room.game && player && player.color !== null) doMove(room, player.color, data && data.horse);
    } catch (err) {
      console.error('move error:', err);
    }
  });

  socket.on('restart', () => {
    try {
      const { room } = ctx(socket);
      if (!room || room.state !== 'finished') return;
      room.players.filter((p) => !p.connected).forEach((p) => removePlayer(room, p.pid));
      if (rooms.get(room.code) !== room) return;
      if (room.players.length < 2) {
        room.state = 'lobby';
        room.game = null;
        sendRoom(room);
        return;
      }
      startNewGame(room);
    } catch (err) {
      console.error('restart error:', err);
    }
  });

  socket.on('leaveRoom', () => {
    try {
      const { room, player } = ctx(socket);
      if (room && player) removePlayer(room, player.pid);
      socket.data = {};
      socket.emit('left');
    } catch (err) {
      console.error('leaveRoom error:', err);
    }
  });

  socket.on('disconnect', () => {
    try {
      const { room, player } = ctx(socket);
      if (!room || !player || player.socketId !== socket.id) return;
      player.connected = false;
      player.socketId = null;
      if (room.state === 'lobby') {
        player.dropTimer = setTimeout(() => {
          if (rooms.get(room.code) === room && !player.connected) removePlayer(room, player.pid);
        }, LOBBY_GRACE_MS);
      } else {
        scheduleAuto(room);
      }
      sendRoom(room);
    } catch (err) {
      console.error('disconnect error:', err);
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (room.players.some((p) => p.connected)) {
      room.emptySince = null;
    } else if (!room.emptySince) {
      room.emptySince = now;
    } else if (now - room.emptySince > ROOM_IDLE_MS) {
      destroyRoom(room);
    }
  }
}, 30 * 1000).unref();

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err);
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Petits chevaux : serveur lancé sur le port ${PORT}`));
}

module.exports = { computeMove, validMoves, newGame, ringIndex, server, io };