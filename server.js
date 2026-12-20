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
// Couleurs, dans l'ordre horaire du plateau : 0 Jaune, 1 Bleu, 2 Rouge, 3 Vert
const COLOR_NAMES = ['Jaune', 'Bleu', 'Rouge', 'Vert'];
const RING_LEN = 56;                    // cases rondes du parcours extérieur
const START_OFFSET = [0, 14, 28, 42];   // index sur l'anneau de la case départ de chaque couleur
const TRACK_END = 55;                   // case ronde juste devant l'escalier
const STAIR_TOP = TRACK_END + 6;        // 61 = marche 6
const GOAL_OUT = STAIR_TOP + 1;         // 62 = cheval sorti du jeu après un 6 sur la marche 6
/*
 * Position d'un cheval (relative à sa couleur) :
 *   -1        écurie
 *   0..55     parcours (0 = case départ à flèche, 55 = case devant l'escalier)
 *   56..61    marches 1 à 6 de l'escalier
 *   62        sorti du jeu (victoire quand les 4 chevaux sont à 62)
 */

// Délais (le mode FAST ne sert qu'aux tests automatisés)
const FAST = process.env.PC_FAST === '1';
const DICE_MS = FAST ? 0 : 900;         // durée de l'animation du dé côté client
const NO_MOVE_MS = FAST ? 5 : 1500;     // pause avant de passer le tour si aucun coup
const AUTO_MS = FAST ? 5 : 1600;        // délai de jeu automatique d'un joueur déconnecté
const LOBBY_GRACE_MS = 30 * 1000;
const ROOM_IDLE_MS = 5 * 60 * 1000;

/* =====================================================================
 *  Règles : déplacements, captures, victoire
 * ===================================================================== */
const ringIndex = (color, pos) => (START_OFFSET[color] + pos) % RING_LEN;

/**
 * Calcule le déplacement du cheval `h` de `color` avec le dé `d`.
 * Retourne null s'il est impossible, sinon { to, path, captures }.
 */
function computeMove(g, color, h, d) {
  const mine = g.horses[color];
  if (!mine) return null;
  const p = mine[h];
  const path = [];
  let to;

  if (p === -1) {
    // Sortie d'écurie : uniquement avec un 6
    if (d !== 6) return null;
    to = 0;
    path.push(0);
  } else if (p >= TRACK_END) {
    // Sur la case 55 ou dans l'escalier : il faut le chiffre exact de la marche suivante
    // Sur la marche 6 (61), il faut un 6 pour sortir du jeu (62)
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
      // Rebond : on va jusqu'à 55 puis on recule du surplus
      for (let i = p + 1; i <= TRACK_END; i++) path.push(i);
      to = 2 * TRACK_END - t;
      for (let i = TRACK_END - 1; i >= to; i--) path.push(i);
    }
  }

  // Un seul cheval par case (et par marche) pour un même joueur, sauf une fois sorti du jeu
  if (to !== GOAL_OUT && mine.some((q, i) => i !== h && q === to)) return null;

  // Capture : uniquement sur le parcours extérieur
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
    phase: 'roll',          // roll | move | nomove | over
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

/** Retire de la partie un joueur qui l'a quittée. */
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

/** Fin d'un tour sans coup possible (passage automatique). */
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

/** Un joueur déconnecté ne bloque pas la partie : on joue à sa place. */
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

  // Reprise de session après un rechargement ou une coupure réseau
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

// Nettoyage des salles abandonnées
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
```[cite: 5]

### 2. `public/client.js` complet

```js
(() => {
  'use strict';

  /* =====================================================================
   *  Géométrie du plateau (grille 15x15, lignes/colonnes 0..14)
   * ===================================================================== */
  const COLOR_NAMES = ['Jaune', 'Bleu', 'Rouge', 'Vert'];
  const START_OFFSET = [0, 14, 28, 42];
  const GOAL_OUT = 62;
  const CELL = 100 / 15;   // taille d'une case, en % du plateau
  const PAWN = 6;          // taille d'un pion, en % du plateau
  const STEP_MS = 230;     // durée d'un saut de case
  const DICE_MS = 900;     // durée de l'animation du dé
  const GLYPH = '\u265E\uFE0E';
  const FACES = { 0: [], 1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };

  // Parcours extérieur : 56 cases rondes dans le sens horaire (14 par couleur)
  const RING = [];
  const ring = (r, c) => RING.push([r, c]);
  // Jaune : (6,0) -> (6,6) -> (0,6) -> (0,7)
  for (let c = 0; c <= 6; c++) ring(6, c);
  for (let r = 5; r >= 0; r--) ring(r, 6);
  ring(0, 7);
  // Bleu : (0,8) -> (6,8) -> (6,14) -> (7,14)
  for (let r = 0; r <= 6; r++) ring(r, 8);
  for (let c = 9; c <= 14; c++) ring(6, c);
  ring(7, 14);
  // Rouge : (8,14) -> (8,8) -> (14,8) -> (14,7)
  for (let c = 14; c >= 8; c--) ring(8, c);
  for (let r = 9; r <= 14; r++) ring(r, 8);
  ring(14, 7);
  // Vert : (14,6) -> (8,6) -> (8,0) -> (7,0)
  for (let r = 14; r >= 8; r--) ring(r, 6);
  for (let c = 5; c >= 0; c--) ring(8, c);
  ring(7, 0);

  // Escaliers (marches 1 à 6, vers le centre)
  const STAIRS = [
    [1, 2, 3, 4, 5, 6].map((c) => [7, c]),
    [1, 2, 3, 4, 5, 6].map((r) => [r, 7]),
    [13, 12, 11, 10, 9, 8].map((c) => [7, c]),
    [13, 12, 11, 10, 9, 8].map((r) => [r, 7]),
  ];
  // Écuries 6x6 (coin haut-gauche) et emplacements des 4 chevaux
  const STABLES = [[0, 0], [0, 9], [9, 9], [9, 0]];
  const SLOTS = [[1.5, 1.5], [1.5, 3.5], [3.5, 1.5], [3.5, 3.5]];
  // Zone « sortis » autour du centre pour les chevaux à pos >= 62
  const OUT_SLOTS = [
    [6.4, 6.4],   // Jaune
    [6.4, 7.6],   // Bleu
    [7.6, 7.6],   // Rouge
    [7.6, 6.4],   // Vert
  ];

  const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h14M12.5 5.5 19 12l-6.5 6.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /** Coordonnées [ligne, colonne] (éventuellement fractionnaires) d'un cheval. */
  function coordsOf(color, pos, horse) {
    if (pos === -1) return [STABLES[color][0] + SLOTS[horse][0], STABLES[color][1] + SLOTS[horse][1]];
    if (pos <= 55) return RING[(START_OFFSET[color] + pos) % 56];
    if (pos >= GOAL_OUT) {
      const [r, c] = OUT_SLOTS[color];
      const off = (horse - 1.5) * 0.22;
      return [r + off * 0.35, c + off];
    }
    return STAIRS[color][pos - 56];
  }

  /* =====================================================================
   *  Utilitaires
   * ===================================================================== */
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function el(tag, cls, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  function getToken() {
    const make = () => Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2);
    try {
      let t = localStorage.getItem('pc_token');
      if (!t) {
        t = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : make();
        localStorage.setItem('pc_token', t);
      }
      return t;
    } catch (e) {
      return make();
    }
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3400);
  }

  function showScreen(name) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
  }

  /* =====================================================================
   *  État
   * ===================================================================== */
  const S = {
    token: getToken(),
    pid: null,
    room: null,     // { code, state, hostPid, players }
    snap: null,     // dernier état de partie reçu
    busy: false,    // animation en cours
    waiting: false, // action envoyée, réponse du serveur attendue
  };

  const sortedPlayers = () => (S.room ? S.room.players.slice().sort((a, b) => a.color - b.color) : []);
  const playerByColor = (c) => sortedPlayers().find((p) => p.color === c);
  const myColor = () => {
    const me = S.room && S.room.players.find((p) => p.pid === S.pid);
    return me ? me.color : null;
  };
  const nameOfColor = (c) => (playerByColor(c) || {}).name || COLOR_NAMES[c];

  /* =====================================================================
   *  Construction du plateau
   * ===================================================================== */
  const pawns = {};
  let boardBuilt = false;

  function place(e, r, c, w = 1, h = 1) {
    e.style.left = c * CELL + '%';
    e.style.top = r * CELL + '%';
    e.style.width = w * CELL + '%';
    e.style.height = h * CELL + '%';
  }

  function setPawn(p, r, c) {
    p.style.left = c * CELL + (CELL - PAWN) / 2 + '%';
    p.style.top = r * CELL + (CELL - PAWN) / 2 + '%';
  }

  function buildBoard() {
    const grid = $('grid');
    grid.innerHTML = '';

    STABLES.forEach(([r, c], k) => {
      const s = el('div', 'stable c' + k, grid);
      s.dataset.color = k;
      place(s, r, c, 6, 6);
      SLOTS.forEach(([sr, sc]) => place(el('div', 'slot c' + k, grid), r + sr, c + sc));
    });

    RING.forEach(([r, c], i) => {
      const seg = Math.floor(i / 14);
      const k = i % 14;
      const col = k === 13 ? (seg + 1) % 4 : seg;   // dernière case : couleur de l'escalier qu'elle dessert
      const cell = el('div', 'cell c' + col, grid);
      place(cell, r, c);
      const dot = el('i', 'dot-r', cell);
      if (k === 0) {                                // case départ avec flèche blanche
        dot.innerHTML = ARROW;
        dot.firstChild.style.transform = 'rotate(' + seg * 90 + 'deg)';
      }
    });

    STAIRS.forEach((cells, k) => cells.forEach(([r, c], i) => {
      const cell = el('div', 'cell c' + k, grid);
      place(cell, r, c);
      el('i', 'tile', cell).textContent = i + 1;
    }));

    place(el('div', 'center', grid), 7, 7);

    for (let c = 0; c < 4; c++) {
      for (let h = 0; h < 4; h++) {
        const p = el('div', 'pawn c' + c, grid);
        p.dataset.color = c;
        p.dataset.horse = h;
        el('div', 'body', p).textContent = GLYPH;
        const [r, col] = coordsOf(c, -1, h);
        setPawn(p, r, col);
        p.addEventListener('click', onPawnClick);
        p.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPawnClick({ currentTarget: p }); }
        });
        pawns[c + '-' + h] = p;
      }
    }
    boardBuilt = true;
  }

  /* =====================================================================
   *  Dé
   * ===================================================================== */
  let pips = [];
  function buildDie() {
    const die = $('die');
    die.innerHTML = '';
    pips = [];
    for (let i = 0; i < 9; i++) pips.push(el('i', '', die));
    setFace(0);
  }
  function setFace(n) {
    pips.forEach((p, i) => p.classList.toggle('on', (FACES[n] || []).includes(i)));
  }
  async function animateDice(value, color) {
    const die = $('die');
    die.className = 'die c' + color + ' rolling';
    const t0 = performance.now();
    while (performance.now() - t0 < DICE_MS) {
      setFace(1 + Math.floor(Math.random() * 6));
      await sleep(80);
    }
    die.classList.remove('rolling');
    setFace(value);
  }

  /* =====================================================================
   *  Animations de pions
   * ===================================================================== */
  async function animateMove(ev) {
    const p = pawns[ev.color + '-' + ev.horse];
    p.classList.add('moving');
    for (const pos of ev.path) {
      const [r, c] = coordsOf(ev.color, pos, ev.horse);
      setPawn(p, r, c);
      const body = p.firstChild;
      body.classList.remove('hop');
      void body.offsetWidth;
      body.classList.add('hop');
      await sleep(STEP_MS);
    }
    p.classList.remove('moving');

    if (ev.captures && ev.captures.length) {
      const hit = ev.captures.map((cp) => pawns[cp.color + '-' + cp.horse]);
      hit.forEach((h) => h.classList.add('hit'));
      await sleep(380);
      ev.captures.forEach((cp, i) => {
        const [r, c] = coordsOf(cp.color, -1, cp.horse);
        hit[i].classList.remove('hit');
        hit[i].classList.add('slow');
        setPawn(hit[i], r, c);
      });
      await sleep(480);
      hit.forEach((h) => h.classList.remove('slow'));
    }
  }

  /* =====================================================================
   *  Rendu
   * ===================================================================== */
  function fallbackHorses() {
    const hs = [null, null, null, null];
    if (S.room) S.room.players.forEach((p) => { hs[p.color] = [-1, -1, -1, -1]; });
    return hs;
  }

  function renderPawns(instant) {
    if (!boardBuilt) return;
    const grid = $('grid');
    const s = S.snap;
    const horses = s ? s.horses : fallbackHorses();
    const mc = myColor();
    const canPick = !!s && s.phase === 'move' && s.turn === mc && !S.busy && !S.waiting && !s.over;
    if (instant) grid.classList.add('instant');
    for (let c = 0; c < 4; c++) {
      for (let h = 0; h < 4; h++) {
        const p = pawns[c + '-' + h];
        const hs = horses[c];
        if (!hs) { p.style.display = 'none'; continue; }
        p.style.display = '';
        const [r, col] = coordsOf(c, hs[h], h);
        setPawn(p, r, col);
        const valid = canPick && c === mc && s.valid.includes(h);
        p.classList.toggle('valid', valid);
        p.tabIndex = valid ? 0 : -1;
        if (valid) {
          p.setAttribute('role', 'button');
          p.setAttribute('aria-label', 'Jouer le cheval ' + (h + 1));
        } else {
          p.removeAttribute('role');
          p.removeAttribute('aria-label');
        }
      }
    }
    document.querySelectorAll('.stable').forEach((st) => {
      st.classList.toggle('turn', !!s && !s.over && Number(st.dataset.color) === s.turn);
    });
    if (instant) {
      void grid.offsetWidth;
      grid.classList.remove('instant');
    }
  }

  function canRoll() {
    const s = S.snap;
    return !!s && !s.over && s.phase === 'roll' && s.turn === myColor() && !S.busy && !S.waiting;
  }

  function renderStatus() {
    const s = S.snap;
    const chip = $('status-chip');
    const txt = $('status-text');
    if (!s) { txt.textContent = 'Préparation de la partie…'; return; }
    chip.className = 'dot c' + s.turn;
    if (s.over) { txt.textContent = 'Partie terminée'; return; }
    const mine = s.turn === myColor();
    const who = nameOfColor(s.turn);
    if (s.phase === 'roll') {
      txt.textContent = mine ? 'À toi de lancer le dé !' : who + ' va lancer le dé…';
    } else if (s.phase === 'move') {
      txt.textContent = mine
        ? 'Tu as fait ' + s.dice + '. Touche un cheval qui brille.'
        : who + ' a fait ' + s.dice + ' et choisit un cheval…';
    } else {
      txt.textContent = (mine ? 'Tu as fait ' : who + ' a fait ') + s.dice + ' : aucun coup possible.';
    }
  }

  function renderDie() {
    const s = S.snap;
    const die = $('die');
    die.className = 'die c' + (s ? s.turn : 0);
    setFace(s && s.dice ? s.dice : 0);
  }

  function renderPlayers() {
    const ul = $('game-players');
    ul.innerHTML = '';
    for (const p of sortedPlayers()) {
      const hs = S.snap && S.snap.horses[p.color];
      const li = el('li', 'c' + p.color, ul);
      if (S.snap && !S.snap.over && S.snap.turn === p.color) li.classList.add('active');
      el('span', 'dot', li);
      el('span', 'pname', li).textContent = p.name + (p.pid === S.pid ? ' (toi)' : '');
      if (!p.connected) el('span', 'tag', li).textContent = 'hors ligne';
      if (hs) el('span', 'pmeta', li).textContent = 'sortis ' + hs.filter((q) => q >= GOAL_OUT).length + '/4';
    }
  }

  function renderLog() {
    const ol = $('log');
    ol.innerHTML = '';
    const lines = S.snap ? S.snap.log.slice().reverse() : [];
    lines.forEach((t) => { el('li', '', ol).textContent = t; });
  }

  function renderAll(instant) {
    if (!S.room) return;
    $('game-code').textContent = S.room.code;
    renderPawns(instant);
    renderDie();
    renderStatus();
    renderPlayers();
    renderLog();
    $('btn-roll').disabled = !canRoll();
  }

  function showOverlay(snap) {
    const rk = snap.ranking || [];
    const list = $('rank-list');
    list.innerHTML = '';
    const winner = rk[0];
    $('overlay-title').textContent = !winner ? 'Partie terminée'
      : winner.color === myColor() ? 'Bravo, tu as gagné !' : winner.name + ' remporte la partie !';
    rk.forEach((r, i) => {
      const li = el('li', 'c' + r.color, list);
      el('span', 'place', li).textContent = i === 0 ? '1er' : (i + 1) + 'e';
      el('span', 'pname', li).textContent = r.name;
      el('span', 'pmeta', li).textContent = r.out ? 'a quitté' : 'sortis ' + r.home + '/4';
    });
    $('overlay').classList.remove('hidden');
  }
  const hideOverlay = () => $('overlay').classList.add('hidden');

  /* ---------- Salon ---------- */
  function renderLobby() {
    const room = S.room;
    if (!room) return;
    $('lobby-code').textContent = room.code;

    const list = $('lobby-players');
    list.innerHTML = '';
    for (const p of sortedPlayers()) {
      const li = el('li', 'c' + p.color, list);
      el('span', 'dot', li);
      el('span', 'pname', li).textContent = p.name + (p.pid === S.pid ? ' (toi)' : '');
      if (p.pid === room.hostPid) el('span', 'tag', li).textContent = 'hôte';
      if (!p.connected) el('span', 'tag', li).textContent = 'hors ligne';
    }

    const picker = $('color-picker');
    picker.innerHTML = '';
    for (let k = 0; k < 4; k++) {
      const owner = room.players.find((p) => p.color === k);
      const b = el('button', 'swatch c' + k, picker);
      b.type = 'button';
      el('span', 'disc', b).textContent = GLYPH;
      el('small', '', b).textContent = owner ? owner.name : COLOR_NAMES[k];
      b.setAttribute('aria-label', COLOR_NAMES[k] + (owner ? ' (pris par ' + owner.name + ')' : ''));
      if (owner && owner.pid === S.pid) b.classList.add('mine');
      else if (owner) b.disabled = true;
      b.addEventListener('click', () => socket.emit('chooseColor', k));
    }

    const isHost = room.hostPid === S.pid;
    const host = room.players.find((p) => p.pid === room.hostPid);
    $('btn-start').hidden = !isHost;
    $('btn-start').disabled = !(isHost && room.players.length >= 2);
    $('lobby-hint').textContent = isHost
      ? (room.players.length < 2 ? 'Il faut au moins 2 joueurs pour lancer la partie.' : 'Lance la partie quand tout le monde est là.')
      : 'En attente de ' + (host ? host.name : "l'hôte") + '…';
  }

  /* =====================================================================
   *  Actions du joueur
   * ===================================================================== */
  function lockWaiting() {
    S.waiting = true;
    renderAll();
    setTimeout(() => {          // garde-fou si le serveur ignore l'action
      if (S.waiting) { S.waiting = false; renderAll(); }
    }, 3000);
  }

  function doRoll() {
    if (!canRoll()) return;
    socket.emit('roll');
    lockWaiting();
  }

  function onPawnClick(e) {
    const p = e.currentTarget;
    if (!p.classList.contains('valid') || S.busy || S.waiting) return;
    socket.emit('move', { horse: Number(p.dataset.horse) });
    lockWaiting();
  }

  function resetToHome() {
    S.room = null;
    S.snap = null;
    S.pid = null;
    S.busy = false;
    S.waiting = false;
    hideOverlay();
    showScreen('home');
  }

  function leave() {
    socket.emit('leaveRoom');
    resetToHome();
  }

  /* =====================================================================
   *  Réseau
   * ===================================================================== */
  const socket = io();

  let chain = Promise.resolve();
  const enqueue = (fn) => { chain = chain.then(fn).catch((e) => console.error(e)); };

  socket.on('connect', () => socket.emit('rejoin', { token: S.token }));
  socket.on('session', (d) => { S.pid = d.pid; });
  socket.on('errorMsg', (m) => { S.waiting = false; toast(m); renderAll(); });
  socket.on('left', resetToHome);
  socket.on('noSession', () => {
    if (S.room) {
      toast('La connexion a été perdue : la salle n’existe plus.');
      resetToHome();
    }
  });

  socket.on('room', (room) => enqueue(() => {
    S.room = room;
    if (room.state === 'lobby') {
      S.snap = null;
      hideOverlay();
      showScreen('lobby');
      renderLobby();
    } else {
      showScreen('game');
      if (!boardBuilt) buildBoard();
      renderAll();
    }
  }));

  socket.on('game', (msg) => enqueue(async () => {
    const { snap, event } = msg;
    showScreen('game');
    if (!boardBuilt) buildBoard();
    S.busy = true;
    S.waiting = false;
    let instant = false;
    try {
      if (event) {
        if (event.type === 'start' || event.type === 'sync') {
          hideOverlay();
          instant = true;
        } else if (event.type === 'roll') {
          await animateDice(event.value, event.color);
        } else if (event.type === 'move') {
          await animateMove(event);
        }
      }
    } finally {
      S.snap = snap;
      S.busy = false;
      renderAll(instant);
      if (snap.over) showOverlay(snap);
    }
  }));

  /* =====================================================================
   *  Interface
   * ===================================================================== */
  function getName() {
    const n = $('name').value.trim();
    if (!n) {
      toast('Entre un pseudo pour continuer.');
      $('name').focus();
      return null;
    }
    try { localStorage.setItem('pc_name', n); } catch (e) { /* stockage indisponible */ }
    return n;
  }

  $('btn-create').addEventListener('click', () => {
    const name = getName();
    if (name) socket.emit('createRoom', { name, token: S.token });
  });

  function join() {
    const name = getName();
    if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (code.length !== 4) { toast('Le code de la salle comporte 4 lettres.'); $('code').focus(); return; }
    socket.emit('joinRoom', { name, code, token: S.token });
  }
  $('btn-join').addEventListener('click', join);
  $('code').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); });
  $('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  $('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-create').click(); });

  $('btn-copy').addEventListener('click', async () => {
    if (!S.room) return;
    const link = location.origin + '/?room=' + S.room.code;
    try {
      await navigator.clipboard.writeText(link);
      toast('Lien copié !');
    } catch (e) {
      toast('Code de la salle : ' + S.room.code);
    }
  });

  $('btn-start').addEventListener('click', () => socket.emit('startGame'));
  $('btn-leave-lobby').addEventListener('click', leave);
  $('btn-leave-game').addEventListener('click', leave);
  $('btn-leave-end').addEventListener('click', leave);
  $('btn-replay').addEventListener('click', () => socket.emit('restart'));
  $('btn-roll').addEventListener('click', doRoll);
  $('die').addEventListener('click', doRoll);

  // Pseudo mémorisé et code de salle fourni par un lien d'invitation
  try { $('name').value = localStorage.getItem('pc_name') || ''; } catch (e) { /* ignoré */ }
  const invited = new URLSearchParams(location.search).get('room');
  if (invited) $('code').value = invited.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);

  buildDie();
  buildBoard();
})();
```[cite: 6]