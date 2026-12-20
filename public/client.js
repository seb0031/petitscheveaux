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

  /* =====================================================================
   *  Effets sonores (Web Audio API, sans fichiers externes)
   * ===================================================================== */
  let audioCtx = null;
  let muted = false;
  try { muted = localStorage.getItem('pc_muted') === '1'; } catch (e) { /* ignoré */ }

  function unlockAudio() {
    if (muted) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }

  function tone(freq, duration, type = 'sine', gainPeak = 0.08, delay = 0) {
    if (muted || !audioCtx || audioCtx.state !== 'running') return;
    const now = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  const sfx = {
    diceTick: () => tone(520 + Math.random() * 140, 0.04, 'triangle', 0.05),
    hop:      () => tone(340, 0.06, 'sine', 0.05),
    exitOut:  () => { tone(523, 0.12, 'triangle', 0.09, 0); tone(784, 0.18, 'triangle', 0.09, 0.09); },
    capture:  () => { tone(240, 0.14, 'sawtooth', 0.07, 0); tone(140, 0.2, 'sawtooth', 0.07, 0.08); },
    win:      () => {
      [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.2, 'triangle', 0.09, i * 0.1));
    },
  };

  document.addEventListener('pointerdown', unlockAudio, { passive: true });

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
      sfx.diceTick();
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
      sfx.hop();
      await sleep(STEP_MS);
    }
    p.classList.remove('moving');

    if (ev.to >= GOAL_OUT) sfx.exitOut();

    if (ev.captures && ev.captures.length) {
      sfx.capture();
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
    if (winner) sfx.win();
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
    unlockAudio();
    socket.emit('roll');
    lockWaiting();
  }

  function onPawnClick(e) {
    const p = e.currentTarget;
    if (!p.classList.contains('valid') || S.busy || S.waiting) return;
    unlockAudio();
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