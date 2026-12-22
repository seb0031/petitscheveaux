'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
// Ping rapproché : une connexion morte (changement de réseau) est détectée en moins de 20 s
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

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
const OUT = STAIR_TOP + 1;              // 62 = cheval sorti du jeu (il faut un 6 depuis la marche 6)
/*
 * Position d'un cheval (relative à sa couleur) :
 *   -1        écurie
 *   0..55     parcours (0 = case départ à flèche, 55 = case devant l'escalier)
 *   56..61    marches 1 à 6 de l'escalier
 *   62        sorti du jeu (les 4 chevaux sortis = victoire)
 */

// Délais (le mode FAST ne sert qu'aux tests automatisés)
const FAST = process.env.PC_FAST === '1';
const DICE_MS = FAST ? 0 : 900;         // durée de l'animation du dé côté client
const NO_MOVE_MS = FAST ? 5 : 1500;     // pause avant de passer le tour si aucun coup
const AUTO_MS = FAST ? 5 : 1600;        // délai de jeu automatique d'un joueur déconnecté
const AUTO_GRACE_MS = FAST ? 1500 : 20000; // temps laissé à un joueur déconnecté pour revenir avant qu'on joue à sa place
const LOBBY_GRACE_MS = 30 * 1000;
const REACTIONS = ['👏', '😱', '😂', '😭', '😤'];    // réactions rapides autorisées
// Identifiant de version : change à chaque démarrage. Un navigateur resté ouvert pendant un redéploiement
// garde l'ancien code : en voyant l'identifiant changer, il se recharge tout seul.
const BUILD_ID = Date.now().toString(36);
const MAX_SPECTATORS = 10;              // spectateurs par salle
const SPECTATOR_GRACE_MS = FAST ? 500 : 60 * 1000;   // temps laissé à un spectateur déconnecté pour revenir
const NUDGE_EMOJI = '😤';                // cette réaction fait aussi vibrer le joueur dont c'est le tour
const NUDGE_COOLDOWN_MS = 3000;         // une seule vibration par salle toutes les 3 s (anti-harcèlement)
const KEEP_AWAKE_MS = Number(process.env.KEEP_AWAKE_MS) || 10 * 60 * 1000;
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
  const p = mine[h];
  const path = [];
  let to;

  if (p === -1) {
    // Sortie d'écurie : uniquement avec un 6
    if (d !== 6) return null;
    to = 0;
    path.push(0);
  } else if (p >= TRACK_END) {
    // Sur la case 55 ou dans l'escalier : chiffre exact de la marche suivante.
    // Depuis la marche 6, il faut obligatoirement un 6 pour sortir du jeu.
    if (p >= OUT) return null;
    const need = p === STAIR_TOP ? 6 : p - TRACK_END + 1;
    if (d !== need) return null;
    to = p + 1;
    path.push(to);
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

  // Un seul cheval par case (et par marche) pour un même joueur
  // (plusieurs chevaux peuvent être sortis du jeu)
  if (to !== OUT && mine.some((q, i) => i !== h && q === to)) return null;

  // Capture : uniquement sur le parcours extérieur
  const captures = [];
  if (to <= TRACK_END) {
    const target = ringIndex(color, to);
    for (const oc of g.active) {
      if (oc === color) continue;
      g.horses[oc].forEach((q, oh) => {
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
    const score = m.captures.length * 1000 + (m.to === OUT ? 900 : 0) + (m.to > TRACK_END ? 500 : 0) + (g.horses[color][h] === -1 ? 300 : 0) + m.to;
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
        done: hs ? hs.filter((q) => q === OUT).length : 0,
        score: hs ? hs.reduce((s, q) => s + q + 1, 0) : -1,
      };
    });
  list.sort((a, b) => (b.color === winnerColor) - (a.color === winnerColor) || a.out - b.out || b.done - a.done || b.score - a.score);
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
    disconnectedAt: 0,
  };
  room.players.push(p);
  if (!room.hostPid) room.hostPid = p.pid;
  return p;
}

function addSpectator(room, name, token) {
  const s = {
    pid: crypto.randomBytes(4).toString('hex'),
    token,
    name,
    connected: true,
    socketId: null,
    dropTimer: null,
    lastReact: 0,
  };
  room.spectators.push(s);
  return s;
}

/** Rattache la socket à un joueur ou à un spectateur de la salle. */
function attach(socket, room, player, role = 'player') {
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
  socket.emit('session', { pid: player.pid, code: room.code, role });
}

function ctx(socket) {
  const room = rooms.get(socket.data.code);
  const player = room ? room.players.find((p) => p.pid === socket.data.pid) : null;
  return player ? { room, player } : { room: null, player: null };
}

/** Comme ctx(), mais retrouve aussi les spectateurs. */
function ctxAny(socket) {
  const room = rooms.get(socket.data.code);
  if (!room) return { room: null, member: null, spectator: false };
  const p = room.players.find((x) => x.pid === socket.data.pid);
  if (p) return { room, member: p, spectator: false };
  const s = room.spectators.find((x) => x.pid === socket.data.pid);
  return s ? { room, member: s, spectator: true } : { room: null, member: null, spectator: false };
}

function sendRoom(room) {
  io.to(room.code).emit('room', {
    code: room.code,
    state: room.state,
    hostPid: room.hostPid,
    players: room.players.map((p) => ({ pid: p.pid, name: p.name, color: p.color, connected: p.connected })),
    spectators: room.spectators.filter((s) => s.connected).map((s) => s.name),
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
  room.spectators.forEach((sp) => {
    clearTimeout(sp.dropTimer);
    const s = sp.socketId ? io.sockets.sockets.get(sp.socketId) : null;
    if (s) {
      s.leave(room.code);
      s.data = {};
      s.emit('errorMsg', 'La partie est terminée : la salle a été fermée.');
      s.emit('left');
    }
  });
  room.spectators = [];
  rooms.delete(room.code);
}

function removeSpectator(room, pid) {
  const idx = room.spectators.findIndex((s) => s.pid === pid);
  if (idx < 0) return;
  const [sp] = room.spectators.splice(idx, 1);
  clearTimeout(sp.dropTimer);
  const s = sp.socketId ? io.sockets.sockets.get(sp.socketId) : null;
  if (s) {
    s.leave(room.code);
    s.data = {};
  }
  sendRoom(room);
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
  const colors = room.players.map((p) => p.color).sort((a, b) => a - b);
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
  else if (m.to === OUT) addLog(room, `${who} fait un 6 et sort un cheval du jeu !`);
  else if (m.to > TRACK_END) addLog(room, `${who} monte à la marche ${m.to - TRACK_END}.`);
  else if (rebound) addLog(room, `${who} atteint l'arrivée, rebondit et recule de ${plural(from + d - TRACK_END, 'case', 'cases')}.`);
  else if (m.to === TRACK_END) addLog(room, `${who} arrive devant son escalier.`);
  else addLog(room, `${who} avance de ${plural(d, 'case', 'cases')}.`);
  m.captures.forEach((cp) => addLog(room, `${who} renvoie un cheval de ${nameOf(room, cp.color)} à l'écurie !`));

  g.phase = 'roll';
  g.valid = [];
  const event = { type: 'move', color, horse: h, from, to: m.to, path: m.path, captures: m.captures, dice: d };

  if (g.horses[color].every((q) => q === OUT)) {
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

/** Fait vibrer uniquement le joueur dont c'est le tour (jamais l'expéditeur, jamais les autres). */
function nudge(room, from, now) {
  const g = room.game;
  if (!g || g.over || room.state !== 'playing') return;
  if (g.phase !== 'roll' && g.phase !== 'move') return;       // rien à presser si le tour passe tout seul
  const target = playerByColor(room, g.turn);
  if (!target || target.pid === from.pid || !target.connected || !target.socketId) return;
  if (now - (room.lastNudge || 0) < NUDGE_COOLDOWN_MS) return;
  room.lastNudge = now;
  io.to(target.socketId).emit('nudge', { name: from.name, color: from.color });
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
  const wait = Math.max(AUTO_MS, (pl.disconnectedAt || 0) + AUTO_GRACE_MS - Date.now());
  room.autoTimer = setTimeout(() => {
    const cur = room.game;
    if (!cur || cur.over || cur.turn !== turn || cur.phase !== phase) return;
    const p2 = playerByColor(room, turn);
    if (!p2 || p2.connected) return;
    if (phase === 'roll') doRoll(room, turn);
    else doMove(room, turn, chooseAuto(cur, turn));
  }, wait);
}

/* =====================================================================
 *  Sockets
 * ===================================================================== */
function leaveOtherRooms(token, exceptCode) {
  for (const room of [...rooms.values()]) {
    if (room.code === exceptCode) continue;
    const p = room.players.find((x) => x.token === token);
    if (p) removePlayer(room, p.pid);
    if (rooms.get(room.code) !== room) continue;          // la salle a été fermée entre-temps
    const sp = room.spectators.find((x) => x.token === token);
    if (sp) removeSpectator(room, sp.pid);
  }
}

io.on('connection', (socket) => {
  socket.data = {};
  socket.emit('build', BUILD_ID);
  const fail = (msg) => socket.emit('errorMsg', msg);

  // Reprise de session après un rechargement ou une coupure réseau
  socket.on('rejoin', (data, ack) => {
    const reply = (ok) => { if (typeof ack === 'function') ack({ ok }); };
    const token = cleanToken(data && data.token);
    if (!token) { socket.emit('noSession'); return reply(false); }
    for (const room of rooms.values()) {
      const p = room.players.find((x) => x.token === token);
      const sp = p ? null : room.spectators.find((x) => x.token === token);
      if (!p && !sp) continue;
      attach(socket, room, p || sp, p ? 'player' : 'spectator');
      sendRoom(room);
      if (room.game) sendGame(room, { type: 'sync' }, socket);
      return reply(true);
    }
    socket.emit('noSession');
    reply(false);
  });

  socket.on('createRoom', (data) => {
    const token = cleanToken(data && data.token);
    const name = cleanName(data && data.name);
    if (!token) return fail('Session invalide : recharge la page.');
    if (!name) return fail('Entre un pseudo pour continuer.');
    leaveOtherRooms(token, null);
    const room = { code: makeCode(), players: [], spectators: [], hostPid: null, state: 'lobby', game: null, timer: null, autoTimer: null, emptySince: null };
    rooms.set(room.code, room);
    const p = addPlayer(room, name, token);
    attach(socket, room, p);
    sendRoom(room);
  });

  socket.on('joinRoom', (data) => {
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
    // Déjà spectateur de cette salle (rechargement de page, changement de réseau) : on reprend sa place
    let sp = room.spectators.find((x) => x.token === token);
    if (sp) {
      attach(socket, room, sp, 'spectator');
      sendRoom(room);
      if (room.game) sendGame(room, { type: 'sync' }, socket);
      return;
    }
    // Partie déjà lancée : on la rejoint en spectateur
    if (room.state !== 'lobby') {
      if (room.spectators.length >= MAX_SPECTATORS) return fail(`Trop de spectateurs sur cette partie (${MAX_SPECTATORS} maximum).`);
      leaveOtherRooms(token, code);
      sp = addSpectator(room, name, token);
      attach(socket, room, sp, 'spectator');
      sendRoom(room);
      if (room.game) sendGame(room, { type: 'sync' }, socket);
      return;
    }
    if (room.players.length >= 4) return fail('La salle est pleine (4 joueurs maximum).');
    leaveOtherRooms(token, code);
    p = addPlayer(room, name, token);
    attach(socket, room, p);
    sendRoom(room);
  });

  socket.on('chooseColor', (c) => {
    const { room, player } = ctx(socket);
    if (!room || room.state !== 'lobby') return;
    c = Number(c);
    if (!Number.isInteger(c) || c < 0 || c > 3) return;
    if (room.players.some((p) => p !== player && p.color === c)) return fail('Cette couleur est déjà prise.');
    player.color = c;
    sendRoom(room);
  });

  socket.on('startGame', () => {
    const { room, player } = ctx(socket);
    if (!room || room.state !== 'lobby') return;
    if (player.pid !== room.hostPid) return fail("Seul l'hôte peut lancer la partie.");
    if (room.players.length < 2) return fail('Il faut au moins 2 joueurs.');
    startNewGame(room);
  });

  socket.on('roll', () => {
    const { room, player } = ctx(socket);
    if (room && room.game) doRoll(room, player.color);
  });

  socket.on('move', (data) => {
    const { room, player } = ctx(socket);
    if (room && room.game) doMove(room, player.color, data && data.horse);
  });

  socket.on('restart', () => {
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
  });

  // Réactions rapides : un emoji visible par toute la salle
  socket.on('react', (emoji) => {
    const { room, member, spectator } = ctxAny(socket);
    if (!room || !REACTIONS.includes(emoji)) return;
    const now = Date.now();
    if (now - (member.lastReact || 0) < 400) return;   // anti-spam
    member.lastReact = now;
    io.to(room.code).emit('reaction', { pid: member.pid, name: member.name, color: spectator ? null : member.color, spectator, emoji });
    if (emoji === NUDGE_EMOJI && !spectator) nudge(room, member, now);   // un spectateur ne fait jamais vibrer un joueur
  });

  // Test de connexion côté client (passage Wi-Fi <-> 4G)
  socket.on('hb', (ack) => { if (typeof ack === 'function') ack(true); });

  socket.on('leaveRoom', (data) => {
    const { room, member, spectator } = ctxAny(socket);
    if (room && member) { if (spectator) removeSpectator(room, member.pid); else removePlayer(room, member.pid); }
    // Si le départ a été envoyé après une reconnexion, la socket n'est pas encore rattachée : on retrouve le joueur par son jeton
    const token = cleanToken(data && data.token);
    if (token) leaveOtherRooms(token, null);
    socket.data = {};
    socket.emit('left');
  });

  socket.on('disconnect', () => {
    const a = ctxAny(socket);
    if (a.spectator) {                      // spectateur : on garde sa place un moment, puis on le retire
      const sp = a.member;
      if (sp.socketId !== socket.id) return;
      sp.connected = false;
      sp.socketId = null;
      sp.dropTimer = setTimeout(() => {
        if (rooms.get(a.room.code) === a.room && !sp.connected) removeSpectator(a.room, sp.pid);
      }, SPECTATOR_GRACE_MS);
      sendRoom(a.room);
      return;
    }
    const { room, player } = ctx(socket);
    if (!room || player.socketId !== socket.id) return;
    player.connected = false;
    player.socketId = null;
    player.disconnectedAt = Date.now();
    if (room.state === 'lobby') {
      player.dropTimer = setTimeout(() => {
        if (rooms.get(room.code) === room && !player.connected) removePlayer(room, player.pid);
      }, LOBBY_GRACE_MS);
    } else {
      scheduleAuto(room);
    }
    sendRoom(room);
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

// Une erreur inattendue ne doit jamais faire tomber le serveur (et donc toutes les parties en cours)
process.on('uncaughtException', (err) => console.error('uncaughtException', err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection', err));

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Petits chevaux : serveur lancé sur le port ${PORT}`);
    // Render (offre gratuite) met le service en veille après 15 min sans requête entrante :
    // une fois réveillé, le serveur s'appelle lui-même par son adresse publique pour rester éveillé.
    // RENDER_EXTERNAL_URL est fournie automatiquement par Render. Désactivation : KEEP_AWAKE=0.
    const self = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    if (self && process.env.KEEP_AWAKE !== '0' && typeof fetch === 'function') {
      setInterval(() => { fetch(self + '/healthz').catch(() => {}); }, KEEP_AWAKE_MS).unref();
      console.log(`Anti-veille actif : ping de ${self}/healthz toutes les ${Math.round(KEEP_AWAKE_MS / 60000)} min`);
    }
  });
}

module.exports = { computeMove, validMoves, newGame, ringIndex, server, io, OUT, rooms, BUILD_ID };
