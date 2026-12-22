(() => {
  'use strict';

  /* =====================================================================
   *  Géométrie du plateau (grille 15x15, lignes/colonnes 0..14)
   * ===================================================================== */
  const COLOR_NAMES = ['Jaune', 'Bleu', 'Rouge', 'Vert'];
  const START_OFFSET = [0, 14, 28, 42];
  const CELL = 100 / 15;   // taille d'une case, en % du plateau
  const PAWN = 6;          // taille d'un pion, en % du plateau
  const STEP_MS = 230;     // durée d'un saut de case
  const DICE_MS = 900;     // durée de l'animation du dé
  const GLYPH = '\u265E\uFE0E';
  const OUT = 62;          // cheval sorti du jeu
  const REACTIONS = ['👏', '😱', '😂', '😭', '😤'];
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

  const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h14M12.5 5.5 19 12l-6.5 6.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /** Coordonnées [ligne, colonne] (éventuellement fractionnaires) d'un cheval. */
  function coordsOf(color, pos, horse) {
    if (pos === -1) return [STABLES[color][0] + SLOTS[horse][0], STABLES[color][1] + SLOTS[horse][1]];
    if (pos <= 55) return RING[(START_OFFSET[color] + pos) % 56];
    if (pos >= OUT) return [7, 7];   // sorti du jeu : on file au centre du plateau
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
   *  Effets sonores (synthétisés avec Web Audio : aucun fichier à charger)
   * ===================================================================== */
  const Sound = (() => {
    let ctx = null;
    let master = null;
    let noiseBuf = null;
    let muted = false;
    try { muted = localStorage.getItem('pc_muted') === '1'; } catch (e) { /* ignoré */ }

    function ensure() {
      try {
        if (!ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return null;
          ctx = new AC();
          master = ctx.createGain();
          master.gain.value = 0.7;
          master.connect(ctx.destination);
        }
        if (ctx.state && ctx.state !== 'running') {
          const r = ctx.resume();
          if (r && r.catch) r.catch(() => {});
        }
        return ctx;
      } catch (e) {
        return null;
      }
    }

    function tone(o) {
      const c = muted ? null : ensure();
      if (!c) return;
      const t0 = c.currentTime + (o.t || 0);
      const d = o.d || 0.12;
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = o.type || 'sine';
      osc.frequency.setValueAtTime(o.f, t0);
      if (o.f2) osc.frequency.exponentialRampToValueAtTime(o.f2, t0 + d);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(o.v || 0.25, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
      osc.connect(g);
      g.connect(master);
      osc.start(t0);
      osc.stop(t0 + d + 0.03);
    }

    function noise(o) {
      const c = muted ? null : ensure();
      if (!c) return;
      if (!noiseBuf) {
        noiseBuf = c.createBuffer(1, Math.floor(c.sampleRate * 0.5), c.sampleRate);
        const data = noiseBuf.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      }
      const t0 = c.currentTime + (o.t || 0);
      const d = o.d || 0.05;
      const src = c.createBufferSource();
      src.buffer = noiseBuf;
      const f = c.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = o.f || 2500;
      f.Q.value = o.q || 1;
      const g = c.createGain();
      g.gain.setValueAtTime(o.v || 0.3, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
      src.connect(f);
      f.connect(g);
      g.connect(master);
      src.start(t0);
      src.stop(t0 + d + 0.02);
    }

    const note = (n) => 440 * Math.pow(2, (n - 9) / 12);   // n = demi-tons au-dessus du do central

    const fx = {
      click() { tone({ f: 900, f2: 600, d: 0.05, type: 'triangle', v: 0.12 }); },
      roll() {   // dé qui roule puis se pose
        [0, 0.07, 0.15, 0.24, 0.34, 0.46, 0.6, 0.76].forEach((t) => {
          noise({ t, d: 0.05, f: 1400 + Math.random() * 2600, q: 2, v: 0.28 });
          tone({ t, f: 180 + Math.random() * 120, f2: 90, d: 0.05, type: 'square', v: 0.05 });
        });
        tone({ t: 0.86, f: 160, f2: 55, d: 0.14, type: 'sine', v: 0.35 });
        noise({ t: 0.86, d: 0.06, f: 800, v: 0.25 });
      },
      six() { [12, 16, 19, 24].forEach((n, i) => tone({ t: i * 0.07, f: note(n), d: 0.16, type: 'triangle', v: 0.22 })); },
      hop() { const f = 480 + Math.random() * 60; tone({ f, f2: f * 1.5, d: 0.08, type: 'sine', v: 0.2 }); },
      leave() { tone({ f: 260, f2: 900, d: 0.18, type: 'triangle', v: 0.25 }); noise({ d: 0.12, f: 4000, q: 0.8, v: 0.12 }); },
      capture() {
        tone({ f: 520, f2: 70, d: 0.4, type: 'sawtooth', v: 0.2 });
        noise({ d: 0.18, f: 1200, q: 0.7, v: 0.35 });
        tone({ t: 0.12, f: 300, f2: 60, d: 0.3, type: 'square', v: 0.1 });
      },
      stair(step) { const f = note(4 + (step || 1) * 2); tone({ f, d: 0.18, type: 'triangle', v: 0.28 }); tone({ f: f * 2, d: 0.12, v: 0.08 }); },
      out() {   // un cheval sort du jeu
        [12, 16, 19, 24, 28].forEach((n, i) => tone({ t: i * 0.09, f: note(n), d: 0.22, type: 'triangle', v: 0.26 }));
        tone({ t: 0.5, f: note(31), d: 0.5, type: 'sine', v: 0.2 });
      },
      ding() { tone({ f: 880, d: 0.18, v: 0.22 }); tone({ t: 0.12, f: 1320, d: 0.28, v: 0.2 }); },
      choose() { tone({ f: 660, d: 0.09, type: 'triangle', v: 0.18 }); },
      nomove() { tone({ f: 220, f2: 130, d: 0.3, type: 'triangle', v: 0.22 }); },
      pop() { tone({ f: 500, f2: 900, d: 0.09, v: 0.18 }); },
      nudge() { [0, 0.2].forEach((t) => tone({ t, f: 240, f2: 150, d: 0.22, type: 'sawtooth', v: 0.16 })); },
      join() { tone({ f: 600, f2: 900, d: 0.1, v: 0.2 }); tone({ t: 0.09, f: 900, f2: 1200, d: 0.12, v: 0.18 }); },
      start() { [0, 4, 7, 12].forEach((n, i) => tone({ t: i * 0.1, f: note(n + 12), d: 0.2, type: 'square', v: 0.1 })); },
      win() {
        [[12, 0, 0.12], [12, 0.14, 0.12], [12, 0.28, 0.12], [16, 0.42, 0.3], [19, 0.75, 0.18], [16, 0.95, 0.12], [19, 1.1, 0.6]].forEach(([n, t, d]) => {
          tone({ t, f: note(n), d, type: 'square', v: 0.12 });
          tone({ t, f: note(n - 12), d, type: 'triangle', v: 0.2 });
        });
      },
      lose() { [[19, 0], [16, 0.2], [12, 0.4], [7, 0.65]].forEach(([n, t]) => tone({ t, f: note(n), d: 0.3, type: 'triangle', v: 0.2 })); },
    };

    return {
      play(name, arg) {
        if (muted || !fx[name]) return;
        try { fx[name](arg); } catch (e) { /* le son ne doit jamais bloquer le jeu */ }
      },
      unlock() { if (!muted) ensure(); },
      isMuted: () => muted,
      toggle() {
        muted = !muted;
        try { localStorage.setItem('pc_muted', muted ? '1' : '0'); } catch (e) { /* ignoré */ }
        if (!muted) { ensure(); fx.click(); }
        return muted;
      },
    };
  })();

  /* =====================================================================
   *  Notifications « À toi de jouer ! » (optionnelles, bouton cloche) quand la page est en
   *  arrière-plan. Nécessite l'autorisation de l'utilisateur et un service worker (/sw.js).
   * ===================================================================== */
  const Notif = (() => {
    const supported = 'Notification' in window && 'serviceWorker' in navigator;
    let on = false;
    let shown = false;
    try { on = localStorage.getItem('pc_notif') === '1'; } catch (e) { /* ignoré */ }
    const save = () => { try { localStorage.setItem('pc_notif', on ? '1' : '0'); } catch (e) { /* ignoré */ } };
    const enabled = () => supported && on && Notification.permission === 'granted';

    async function registration() {
      try {
        return (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.register('/sw.js'));
      } catch (e) {
        return null;
      }
    }
    return {
      supported,
      enabled,
      // À appeler depuis un clic : le navigateur n'affiche la demande d'autorisation qu'à cette condition
      async enable() {
        if (!supported) return 'unsupported';
        let perm = Notification.permission;
        if (perm === 'default') perm = await Notification.requestPermission();
        if (perm !== 'granted') return perm;
        await registration();
        on = true;
        save();
        return 'granted';
      },
      disable() { on = false; save(); },
      async show() {
        if (!enabled()) return;
        try {
          const reg = await registration();
          if (!reg || !reg.showNotification) return;
          await reg.showNotification('Petits chevaux', { body: 'À toi de jouer !', tag: 'pc-turn', renotify: true, vibrate: [200, 100, 200] });
          shown = true;
        } catch (e) { /* ignoré */ }
      },
      async clear() {
        if (!shown) return;
        shown = false;
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg && reg.getNotifications) (await reg.getNotifications({ tag: 'pc-turn' })).forEach((n) => n.close());
        } catch (e) { /* ignoré */ }
      },
    };
  })();

  /* =====================================================================
   *  Alerte de tour : titre qui clignote quand l'onglet n'est pas au premier plan,
   *  et vibration (téléphones Android, page visible : les navigateurs bloquent
   *  la vibration d'une page en arrière-plan).
   * ===================================================================== */
  const Alert = (() => {
    const base = document.title;
    let flash = null;
    const away = () => document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus());
    // Retourne false si la vibration est indisponible (iPhone, ordinateur) ou bloquée par le navigateur
    function buzz(pattern) {
      try { return !!(navigator.vibrate && navigator.vibrate(pattern || [120, 60, 120])); } catch (e) { return false; }
    }
    function unflash() {
      clearInterval(flash);
      flash = null;
      document.title = base;
    }
    function startFlash() {
      if (flash) return;
      let alt = false;
      const tick = () => { alt = !alt; document.title = alt ? '\uD83C\uDFB2 À toi de jouer !' : base; };
      tick();
      flash = setInterval(tick, 1000);
    }
    // Retour sur la page alors que c'est toujours à nous de jouer : on arrête le clignotement et on vibre
    function back() {
      Notif.clear();
      if (!flash) return;
      unflash();
      buzz();
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) back(); });
    window.addEventListener('focus', back);
    return {
      turn() {
        buzz();
        if (away()) { startFlash(); Notif.show(); }
      },
      // Un autre joueur s'impatiente (😤) : vibration plus longue ; si on est en arrière-plan, on réalerte aussi
      nudge() {
        const vibrated = buzz([250, 80, 250, 80, 250]);
        if (away()) { startFlash(); Notif.show(); }
        return vibrated;
      },
      stop() { if (flash) unflash(); Notif.clear(); },
    };
  })();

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
    spectator: false, // true : on regarde la partie sans jouer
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
      el('div', 'stable-name', s);     // nom du joueur, rempli par renderStableNames()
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
    die.classList.add('idle');
    setFace(5);   // dé visible dès le départ (atténué tant qu'il n'a pas été lancé)
  }
  function setFace(n) {
    pips.forEach((p, i) => p.classList.toggle('on', (FACES[n] || []).includes(i)));
  }
  async function animateDice(value, color) {
    const die = $('die');
    die.className = 'die c' + color + ' rolling';
    Sound.play('roll');
    const t0 = performance.now();
    while (performance.now() - t0 < DICE_MS) {
      setFace(1 + Math.floor(Math.random() * 6));
      await sleep(80);
    }
    die.classList.remove('rolling');
    setFace(value);
    if (value === 6) Sound.play('six');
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
      if (ev.from === -1) Sound.play('leave');
      else if (pos === OUT) Sound.play('out');
      else if (pos > 55) Sound.play('stair', pos - 55);
      else Sound.play('hop');
      const body = p.firstChild;
      body.classList.remove('hop');
      void body.offsetWidth;
      body.classList.add('hop');
      await sleep(STEP_MS);
    }
    if (ev.to === OUT) {            // le cheval disparaît au centre du plateau
      p.classList.add('leaving');
      await sleep(380);
    }
    p.classList.remove('moving');

    if (ev.captures && ev.captures.length) {
      const hit = ev.captures.map((cp) => pawns[cp.color + '-' + cp.horse]);
      Sound.play('capture');
      flashReactions();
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
        if (!hs || hs[h] === OUT) { p.style.display = 'none'; p.classList.remove('valid'); continue; }
        p.style.display = '';
        p.classList.remove('leaving');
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
    const box = $('status');
    box.className = 'status';
    if (!s) { txt.textContent = 'Préparation de la partie…'; return; }
    chip.className = 'dot c' + s.turn;
    if (s.over) { txt.textContent = 'Partie terminée'; return; }
    const mine = s.turn === myColor();
    box.className = 'status c' + s.turn + (mine ? ' mine' : '');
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
    const rolled = !!(s && s.dice);
    die.className = 'die c' + (s ? s.turn : 0) + (rolled ? '' : ' idle');
    setFace(rolled ? s.dice : 5);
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
      if (hs) el('span', 'pmeta', li).textContent = 'sortis ' + hs.filter((q) => q === OUT).length + '/4';
    }
  }

  function renderLog() {
    const ol = $('log');
    ol.innerHTML = '';
    const lines = S.snap ? S.snap.log.slice().reverse() : [];
    lines.forEach((t) => { el('li', '', ol).textContent = t; });
  }

  /** Écrit le nom de chaque joueur en haut de son écurie (vide si la couleur n'est pas jouée). */
  function renderStableNames() {
    document.querySelectorAll('.stable').forEach((st) => {
      const p = playerByColor(Number(st.dataset.color));
      const label = st.firstChild;
      label.textContent = p ? p.name : '';
      label.hidden = !p;
    });
  }

  function renderAll(instant) {
    if (!S.room) return;
    $('game-code').textContent = S.room.code;
    renderStableNames();
    renderPawns(instant);
    renderDie();
    renderStatus();
    renderPlayers();
    renderLog();
    renderSpectators();
    $('btn-roll').hidden = S.spectator;
    $('btn-roll').disabled = !canRoll();
  }

  /** Bandeau « tu regardes » pour les spectateurs + liste des spectateurs pour tout le monde. */
  function renderSpectators() {
    const names = (S.room && S.room.spectators) || [];
    $('spec-banner').hidden = !S.spectator;
    const line = $('spectators');
    line.hidden = names.length === 0;
    const shown = names.slice(0, 4).join(', ') + (names.length > 4 ? ' +' + (names.length - 4) : '');
    line.textContent = '\uD83D\uDC40 ' + names.length + (names.length > 1 ? ' spectateurs : ' : ' spectateur : ') + shown;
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
      el('span', 'pmeta', li).textContent = r.out ? 'a quitté' : 'sortis ' + r.done + '/4';
    });
    $('btn-replay').hidden = S.spectator;      // seuls les joueurs relancent une partie
    $('overlay').classList.remove('hidden');
  }
  const hideOverlay = () => $('overlay').classList.add('hidden');

  /* ---------- Réactions rapides ---------- */
  function flashReactions() {
    document.querySelectorAll('.reactions').forEach((box) => {
      box.classList.add('hot');
      setTimeout(() => box.classList.remove('hot'), 2200);
    });
  }

  function showReaction(r) {
    const layer = $('react-layer');
    const f = el('div', 'float ' + (r.spectator ? 'spec' : 'c' + r.color), layer);
    f.style.left = 12 + Math.random() * 70 + '%';
    el('b', '', f).textContent = r.emoji;
    el('span', '', f).textContent = (r.spectator ? '\uD83D\uDC40 ' : '') + r.name;
    Sound.play('pop');
    while (layer.children.length > 12) layer.removeChild(layer.firstChild);
    setTimeout(() => f.remove(), 2600);
  }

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
      b.addEventListener('click', () => send('chooseColor', k));
    }

    const isHost = room.hostPid === S.pid;
    const host = room.players.find((p) => p.pid === room.hostPid);
    $('color-picker').hidden = S.spectator;
    $('lobby-color-title').hidden = S.spectator;
    $('btn-start').hidden = !isHost;
    $('btn-start').disabled = !(isHost && room.players.length >= 2);
    $('lobby-hint').textContent = S.spectator ? 'Tu es spectateur : tu verras la partie démarrer ici.' : isHost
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
    if (!send('roll')) return;
    lockWaiting();
  }

  function onPawnClick(e) {
    const p = e.currentTarget;
    if (!p.classList.contains('valid') || S.busy || S.waiting) return;
    if (!send('move', { horse: Number(p.dataset.horse) })) return;
    lockWaiting();
  }

  function resetToHome() {
    S.room = null;
    S.snap = null;
    S.pid = null;
    S.spectator = false;
    $('spec-banner').hidden = true;
    S.busy = false;
    S.waiting = false;
    alertPrev = null;
    Alert.stop();
    hideOverlay();
    showScreen('home');
  }

  function leave() {
    socket.emit('leaveRoom', { token: S.token });   // mis en attente si la connexion est coupée
    resetToHome();
  }

  /* =====================================================================
   *  Réseau
   * ===================================================================== */
  const socket = io({ reconnectionDelay: 400, reconnectionDelayMax: 2500, timeout: 8000 });

  let chain = Promise.resolve();
  const enqueue = (fn) => { chain = chain.then(fn).catch((e) => console.error(e)); };

  /** Envoie une action au serveur, sauf si la connexion est coupée. */
  function send(event, data) {
    if (!socket.connected) {
      toast('Connexion en cours de rétablissement… réessaie dans un instant.');
      checkConnection();
      return false;
    }
    socket.emit(event, data);
    return true;
  }

  const netEl = $('net');
  function setNet(down) {
    netEl.textContent = down ? 'Connexion perdue : reconnexion en cours…' : '';
    netEl.classList.toggle('show', down);
  }

  /* Passage Wi-Fi <-> 4G : le navigateur ne signale pas toujours la coupure.
     On vérifie donc la connexion dès que le réseau change ou que la page revient au premier plan. */
  let checking = false;
  function checkConnection() {
    if (!socket.connected) { socket.connect(); return; }
    if (checking) return;
    checking = true;
    socket.timeout(3500).emit('hb', (err) => {
      checking = false;
      if (err) {                    // pas de réponse : connexion morte, on la refait
        setNet(true);
        socket.disconnect();
        socket.connect();
      } else {
        setNet(false);
      }
    });
  }
  window.addEventListener('online', checkConnection);
  window.addEventListener('offline', () => setNet(true));
  window.addEventListener('pageshow', checkConnection);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkConnection(); });
  if (navigator.connection && navigator.connection.addEventListener) navigator.connection.addEventListener('change', checkConnection);
  setInterval(() => { if (document.visibilityState === 'visible') checkConnection(); }, 20000);

  // À chaque (re)connexion on reprend sa place : le serveur renvoie la salle et l'état de la partie
  socket.on('connect', () => { setNet(false); socket.emit('rejoin', { token: S.token }); });
  socket.on('disconnect', () => setNet(true));
  socket.on('connect_error', () => setNet(true));
  socket.on('session', (d) => {
    S.pid = d.pid;
    S.spectator = d.role === 'spectator';
    if (S.spectator && !S.room) toast('Tu regardes la partie en spectateur.');
    renderNotifButtons();
  });
  // Le serveur a été redéployé : cette page tourne encore avec l'ancien code, on la recharge
  let build = null;
  socket.on('build', (id) => {
    if (build && build !== id) {
      toast('Nouvelle version du jeu : rechargement…');
      setTimeout(() => location.reload(), 700);
    }
    build = id;
  });
  socket.on('errorMsg', (m) => { S.waiting = false; toast(m); renderAll(); });
  socket.on('left', resetToHome);
  socket.on('noSession', () => {
    if (S.room) {
      toast('La connexion a été perdue : la salle n’existe plus.');
      resetToHome();
    }
  });

  socket.on('room', (room) => enqueue(() => {
    const prev = S.room;
    S.room = room;
    if (room.state === 'lobby') {
      if (prev && prev.code === room.code && prev.state === 'lobby' && room.players.length > prev.players.length) Sound.play('join');
      S.snap = null;
      hideOverlay();
      showScreen('lobby');
      renderLobby();
    } else {
      if (prev && prev.code === room.code && prev.state !== 'lobby' && (room.spectators || []).length > (prev.spectators || []).length) Sound.play('join');
      showScreen('game');
      if (!boardBuilt) buildBoard();
      renderAll();
    }
  }));

  /** Sons d'ambiance liés à l'état de la partie. */
  function cues(snap, prev, event) {
    const mc = myColor();
    if (snap.over) {
      if (event && event.type !== 'sync') {
        const w = snap.ranking && snap.ranking[0];
        Sound.play(S.spectator || (w && w.color === mc) ? 'win' : 'lose');
      }
      return;
    }
    if (event && event.type === 'roll' && snap.phase === 'nomove') Sound.play('nomove');
    if (snap.turn !== mc) return;
    if (snap.phase === 'move' && event && event.type === 'roll') Sound.play('choose');
    else if (snap.phase === 'roll' && !(event && event.type === 'start') && !(prev && !prev.over && prev.phase === 'roll' && prev.turn === snap.turn)) Sound.play('ding');
  }

  // Alerte dès la réception du message (sans attendre les animations, ralenties en arrière-plan)
  let alertPrev = null;
  function notifyTurn(snap) {
    const mine = !snap.over && snap.phase === 'roll' && snap.turn === myColor();
    const wasMine = !!alertPrev && !alertPrev.over && alertPrev.phase === 'roll' && alertPrev.turn === snap.turn;
    if (mine && !wasMine) Alert.turn();
    else if (!mine) Alert.stop();
    alertPrev = snap;
  }

  socket.on('reaction', showReaction);
  socket.on('nudge', (n) => {          // reçu uniquement par le joueur dont c'est le tour
    Alert.nudge();
    Sound.play('nudge');
    toast(n.name + ' s’impatiente ! \uD83D\uDE24');
  });

  socket.on('game', (msg) => { notifyTurn(msg.snap); enqueue(handleGame(msg)); });
  const handleGame = (msg) => async () => {
    const { snap, event } = msg;
    const prev = S.snap;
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
          if (event.type === 'start') Sound.play('start');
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
    cues(snap, prev, event);
  };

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
    if (name) send('createRoom', { name, token: S.token });
  });

  function join() {
    const name = getName();
    if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (code.length !== 4) { toast('Le code de la salle comporte 4 lettres.'); $('code').focus(); return; }
    send('joinRoom', { name, code, token: S.token });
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

  $('btn-start').addEventListener('click', () => send('startGame'));
  $('btn-leave-lobby').addEventListener('click', leave);
  $('btn-leave-game').addEventListener('click', leave);
  $('btn-leave-end').addEventListener('click', leave);
  $('btn-replay').addEventListener('click', () => send('restart'));
  $('btn-roll').addEventListener('click', doRoll);
  $('die').addEventListener('click', doRoll);

  // Pseudo mémorisé et code de salle fourni par un lien d'invitation
  try { $('name').value = localStorage.getItem('pc_name') || ''; } catch (e) { /* ignoré */ }
  const invited = new URLSearchParams(location.search).get('room');
  if (invited) $('code').value = invited.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);

  // Boutons de réaction (partie et écran de fin)
  let reactCooldown = false;
  document.querySelectorAll('.reactions').forEach((box) => {
    REACTIONS.forEach((emoji) => {
      const b = el('button', 'react-btn', box);
      b.type = 'button';
      b.textContent = emoji;
      b.setAttribute('aria-label', 'Réaction ' + emoji);
      b.addEventListener('click', () => {
        if (reactCooldown || !socket.connected) return;
        reactCooldown = true;
        setTimeout(() => { reactCooldown = false; }, 500);
        socket.emit('react', emoji);
      });
    });
  });

  // Cloche : notifications quand la page est en arrière-plan (masquée si le navigateur ne les gère pas)
  function renderNotifButtons() {
    document.querySelectorAll('.notif-btn').forEach((b) => {
      b.hidden = !Notif.supported || S.spectator;    // inutile pour un spectateur
      b.textContent = Notif.enabled() ? '\uD83D\uDD14' : '\uD83D\uDD15';
      b.setAttribute('aria-pressed', String(Notif.enabled()));
      b.setAttribute('aria-label', Notif.enabled() ? 'Désactiver les notifications' : 'Activer les notifications de tour');
    });
  }
  document.querySelectorAll('.notif-btn').forEach((b) => b.addEventListener('click', async () => {
    if (Notif.enabled()) {
      Notif.disable();
      toast('Notifications désactivées.');
    } else {
      const r = await Notif.enable();
      toast(r === 'granted' ? 'Notifications activées : tu seras prévenu quand c’est ton tour.'
        : r === 'denied' ? 'Notifications bloquées : autorise-les dans les réglages du navigateur.'
        : 'Les notifications ne sont pas disponibles sur cet appareil.');
    }
    renderNotifButtons();
  }));
  renderNotifButtons();

  // Son : le navigateur exige un geste de l'utilisateur avant de jouer de l'audio
  ['pointerup', 'touchend', 'click', 'keydown'].forEach((ev) => document.addEventListener(ev, () => Sound.unlock(), { passive: true }));
  document.addEventListener('click', (e) => {
    const t = e.target.closest ? e.target.closest('.btn, .swatch') : null;
    if (t && !t.disabled && t.id !== 'btn-roll') Sound.play('click');
  });
  function renderSoundButtons() {
    document.querySelectorAll('.sound-btn').forEach((b) => {
      b.textContent = Sound.isMuted() ? '\uD83D\uDD07' : '\uD83D\uDD0A';
      b.setAttribute('aria-pressed', String(!Sound.isMuted()));
      b.setAttribute('aria-label', Sound.isMuted() ? 'Activer le son' : 'Couper le son');
    });
  }
  document.querySelectorAll('.sound-btn').forEach((b) => b.addEventListener('click', () => { Sound.toggle(); renderSoundButtons(); }));
  renderSoundButtons();

  buildDie();
  buildBoard();
})();
