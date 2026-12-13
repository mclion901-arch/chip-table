import * as E from './engine.js';

/* =====================================================================
   Chip Table: everything in the browser, no accounts, no server of our own.
   Sync: public MQTT brokers over secure WebSockets. Each table is a topic.
   The latest table state is a *retained* message, so anyone who scans the
   QR code gets the current table instantly. Whoever acts computes the new
   state with the shared engine and publishes it to every broker.
   ===================================================================== */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString();
const rid = (n = 8, abc = 'abcdefghijkmnpqrstuvwxyz23456789') => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => abc[b % abc.length]).join('');
const ROOM_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const STALE_MS = 10 * 3600e3;

const qs = new URLSearchParams(location.search);
let room = (qs.get('t') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
const BROKERS = (qs.get('broker') || 'wss://broker.emqx.io:8084/mqtt,wss://broker.hivemq.com:8884/mqtt,wss://test.mosquitto.org:8081/mqtt').split(',').filter(Boolean);

let me = store.get('ct-me'); if (!me) { me = 'u' + rid(10); store.set('ct-me', me); }
let prof = store.get('ct-prof', { name: '', av: '' });
const ui = { add: 0, actFor: null, sel: [], watch: false, sound: store.get('ct-sound', true), screen: '', pick: null, foldArm: 0, local: false, lastTurnAt: 0, addingLocal: false };
let S = null;          // the table, as this phone knows it
let net = null;
const online = new Map(); // pid -> Map(connection -> {n, av}): online if any server says so
const pending = new Set();

/* ---------------- tiny helpers ---------------- */
function toast(t, ms = 2600) {
  const el = $('#toast'); el.textContent = t; el.classList.remove('hide');
  el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hide'), ms);
}
const buzz = p => { try { navigator.vibrate && navigator.vibrate(p || 25); } catch {} };
function show(id) {
  ui.screen = id;
  $$('.screen').forEach(s => s.classList.toggle('on', s.id === id));
  if (id === 'game') { keepAwake(); requestAnimationFrame(() => render(null, S)); }
}
const tableUrl = r => location.origin + location.pathname.replace(/index\.html$/, '') + '?t=' + r;
const isHost = () => S && S.host === me;
const mine = () => S && E.byId(S, me);
const isGuest = id => String(id).startsWith('g_');
const isOnline = id => ui.local || id === me || (online.get(id)?.size > 0);

/* ---------------- sound ---------------- */
let ac = null;
function audio() { if (!ac) { try { ac = new (window.AudioContext || window.webkitAudioContext)(); } catch {} } if (ac && ac.state === 'suspended') ac.resume(); return ac; }
let lastClick = 0;
const snd = {
  click(v = 1) {
    if (!ui.sound) return; const c = audio(); if (!c) return;
    const now = c.currentTime; if (now - lastClick < 0.03) return; lastClick = now;
    const len = 0.05, buf = c.createBuffer(1, c.sampleRate * len, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 6);
    const src = c.createBufferSource(); src.buffer = buf; src.playbackRate.value = 0.8 + Math.random() * 0.5;
    const f = c.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 3200; f.Q.value = 1.2;
    const g = c.createGain(); g.gain.value = 0.55 * v;
    src.connect(f).connect(g).connect(c.destination); src.start();
  },
  tone(freqs, dur = 0.18, type = 'sine', vol = 0.18, gap = 0.09) {
    if (!ui.sound) return; const c = audio(); if (!c) return;
    freqs.forEach((fq, i) => {
      const o = c.createOscillator(), g = c.createGain(), t = c.currentTime + i * gap;
      o.type = type; o.frequency.value = fq; g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur + 0.05);
    });
  },
  turn() { this.tone([784, 1175], 0.35, 'sine', 0.2, 0.12); },
  win() { this.tone([523, 659, 784, 1047, 1319], 0.3, 'triangle', 0.16, 0.08); },
  fold() { this.tone([180, 120], 0.15, 'sine', 0.2, 0.06); },
  nudge() { this.tone([988, 988, 988], 0.08, 'square', 0.06, 0.12); },
};
document.addEventListener('pointerdown', () => audio(), { once: true });

/* ---------------- screen wake lock ---------------- */
let wake = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wake && document.visibilityState === 'visible') { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ui.screen === 'game') keepAwake(); });

/* ---------------- chips ---------------- */
const COLORS = { 1: ['#f3efe6', '#2b2b2b', '#2b2b2b'], 5: ['#d8352a', '#fff', '#fff'], 25: ['#1e9b53', '#fff', '#fff'], 100: ['#1d1d24', '#fff', '#fff'], 500: ['#7a3db8', '#fff', '#fff'], 1000: ['#f0b429', '#3a2500', '#fff'], 5000: ['#e0702a', '#fff', '#fff'], 25000: ['#2c7be5', '#fff', '#fff'], 100000: ['#e84393', '#fff', '#fff'] };
const chipLabel = d => d >= 1000 ? (d / 1000) + 'K' : String(d);
function chipSVG(d) {
  const [c, t, edge] = COLORS[d] || ['#888', '#fff', '#fff'];
  const lab = chipLabel(d), fs = lab.length > 3 ? 21 : lab.length > 2 ? 25 : 30;
  return `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="${c}"/><circle cx="50" cy="50" r="42" fill="none" stroke="${edge}" stroke-width="11" stroke-dasharray="16.5 16.5" opacity=".92"/><circle cx="50" cy="50" r="48" fill="none" stroke="rgba(0,0,0,.25)" stroke-width="2"/><circle cx="50" cy="50" r="31" fill="${c}" stroke="${edge}" stroke-opacity=".6" stroke-width="2.5" stroke-dasharray="3 3"/><text x="50" y="${50 + fs * 0.36}" text-anchor="middle" font-family="Bungee,Outfit,sans-serif" font-size="${fs}" fill="${t}">${lab}</text></svg>`;
}
function pileHTML(n, maxStacks = 4) {
  if (!n) return '';
  return E.breakdown(n).slice(0, maxStacks).map(([d, k]) =>
    `<div class="stack">${`<i class="disc" style="--c:${(COLORS[d] || COLORS[1])[0]}"></i>`.repeat(Math.min(k, 9))}</div>`).join('');
}
function chipsFor(n, max = 8) {
  const out = [];
  for (const [d, k] of E.breakdown(n)) for (let i = 0; i < k && out.length < max; i++) out.push(d);
  return out.length ? out : [1];
}

/* =====================================================================
   NETWORK
   ===================================================================== */
const T = r => ({ s: `chiptable/v1/${r}/s`, p: `chiptable/v1/${r}/p/`, fx: `chiptable/v1/${r}/fx` });
function makeNet(r) {
  const topics = T(r);
  const conns = [];
  const lastHeal = new Map();
  const api = {
    topics, conns, gotState: false,
    get connected() { return conns.some(c => c.connected); },
    pub(topic, obj, retain = false, only = null) {
      const payload = obj == null ? '' : JSON.stringify(obj);
      for (const c of conns) if (c.connected && (!only || only === c)) c.publish(topic, payload, { qos: 1, retain });
    },
    presence() { api.pub(topics.p + me, { n: prof.name, av: prof.av, t: Date.now() }, true); },
    heal(c) {
      if (!S || Date.now() - (S.ts || 0) > STALE_MS) return;
      const t = lastHeal.get(c) || 0; if (Date.now() - t < 1500) return;
      lastHeal.set(c, Date.now()); api.pub(topics.s, S, true, c);
    },
    stop() { conns.forEach(c => { try { api.pub(topics.p + me, null, true, c); c.end(true); } catch {} }); },
  };
  if (!window.mqtt) { setTimeout(() => onNetStatus(), 0); return api; }
  for (const url of BROKERS) {
    let c;
    try {
      c = mqtt.connect(url, {
        clientId: 'ct_' + rid(12), keepalive: 20, reconnectPeriod: 2500, connectTimeout: 9000, clean: true,
        will: { topic: topics.p + me, payload: '', qos: 0, retain: true },
      });
    } catch { continue; }
    c.on('connect', () => {
      c._got = false;
      c.subscribe([topics.s, topics.p + '+', topics.fx], { qos: 1 });
      if (prof.name && (mine() || isHost())) api.presence();
      // a server that has no copy of the table (or restarted) gets ours
      setTimeout(() => { if (c.connected && !c._got && S) api.heal(c); }, 2500);
      onNetStatus();
    });
    c.on('message', (topic, buf) => {
      const txt = buf && buf.length ? new TextDecoder().decode(buf) : '';
      let data = null; try { data = txt ? JSON.parse(txt) : null; } catch { return; }
      if (topic === topics.s) { c._got = true; if (data) api.gotState = true; onRemoteState(data, c); }
      else if (topic.startsWith(topics.p)) {
        const id = topic.slice(topics.p.length);
        if (!online.has(id)) online.set(id, new Map());
        if (data) online.get(id).set(c, data); else online.get(id).delete(c);
        scheduleRender();
      }
      else if (topic === topics.fx) onFx(data);
    });
    ['close', 'offline', 'reconnect'].forEach(ev => c.on(ev, () => {
      if (ev !== 'reconnect') for (const m of online.values()) m.delete(c);
      onNetStatus(); scheduleRender();
    }));
    c.on('error', () => {});
    conns.push(c);
  }
  return api;
}
function onNetStatus() {
  const ok = net && net.connected;
  $('#netBadge').classList.toggle('hide', ok || ui.local || ui.screen !== 'game');
}

/* ---------------- state flow ---------------- */
function onRemoteState(ns, conn) {
  if (!ns || typeof ns !== 'object' || !Array.isArray(ns.players)) { if (S && conn) net.heal(conn); return; }
  if (E.newer(ns, S)) {
    const old = S; let cur = ns, republish = false;
    for (const a of [...pending]) {
      if ((cur.acts || []).includes(a.id)) { pending.delete(a); continue; }
      if (cur.rev >= a.rev || Date.now() - a.ts > 15000) {
        pending.delete(a);
        // a table set up by someone else wins; never fight over it
        if (a.type === 'setup' || a.type === 'undo' || Date.now() - a.ts > 15000 || (a.tries = (a.tries || 0) + 1) > 3) {
          if (a.type === 'setup' && cur.gid !== a.id) toast('Someone else set the table up first. Grab a seat!', 3500);
          continue;
        }
        const r = E.apply(cur, { ...a, ts: Math.max(a.ts, cur.ts + 1) });
        if (typeof r === 'string') toast('That didn’t go through: someone else moved first');
        else { cur = r; a.rev = r.rev; pending.add(a); republish = true; }
      }
    }
    setState(cur, old);
    if (republish) net.pub(net.topics.s, S, true);
  } else if (S && conn && E.newer(S, ns)) {
    net.heal(conn);
  }
  if (bootWaiting) bootDecide();
}
function setState(n, o) {
  S = n;
  if (ui.local) store.set('ct-local', S); else if (room) store.set('ct-t-' + room, S);
  routeAfterState(o);
  render(o, S);
}
function dispatch(type, data = {}) {
  const a = { id: rid(10), type, by: me, ts: Math.max(Date.now(), (S?.ts || 0) + 1), ...data };
  const r = E.apply(S, a);
  if (typeof r === 'string') { toast(r); buzz(60); return false; }
  a.rev = r.rev;
  if (!ui.local) pending.add(a);
  setState(r, S);
  if (!ui.local && net) net.pub(net.topics.s, S, true);
  return true;
}
function onFx(m) {
  if (!m || typeof m !== 'object') return;
  if (m.k === 'nudge' && m.to === me && ui.screen === 'game') { snd.nudge(); buzz([80, 60, 80, 60, 80]); toast(`${String(m.from || 'Someone').slice(0, 14)} says: your turn!`); }
}

let renderQueued = false;
function scheduleRender() { if (renderQueued) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; if (S) render(null, S); }); }

/* ---------------- routing ---------------- */
function routeAfterState(o) {
  if (!S) return;
  if (ui.screen === 'game') {
    if (S.status === 'closed' && o && o.status !== 'closed') { openLedger(true); }
    if (!ui.local && !ui.watch && !E.byId(S, me) && !isHost() && S.status === 'live' && o && E.byId(o, me)) {
      toast(o.gid !== S.gid ? 'A new game started: grab a seat' : 'You’re no longer at the table', 3500); showJoin();
    } else if (!ui.local && o && o.gid !== S.gid && S.status === 'live' && !E.byId(S, me) && !isHost() && !ui.watch) { toast('A new game started: grab a seat', 3500); showJoin(); }
  }
  if (ui.screen === 'join') renderJoin();
}

/* =====================================================================
   LANDING
   ===================================================================== */
function renderLanding() {
  // hero chips
  const spots = [[10, 12, 5], [84, 14, 100], [90, 44, 25], [64, 24, 1000], [38, 9, 500]];
  $('#heroArt').innerHTML = spots.map(([x, y, d], i) => `<div style="position:absolute;left:${x}%;top:${y}%;width:${46 + (i % 3) * 12}px;transform:translate(-50%,-50%) rotate(${i * 37}deg);filter:drop-shadow(0 8px 6px rgba(0,0,0,.45));animation:float ${3 + i * 0.4}s ease-in-out infinite alternate">${chipSVG(d)}</div>`).join('') +
    '<style>@keyframes float{to{transform:translate(-50%,-62%) rotate(20deg)}}</style>';
  const mt = store.get('ct-tables', []);
  $('#myTables').innerHTML = mt.length ? '<h3>Your tables</h3>' + mt.slice(0, 4).map(t => `<div class="tbl"><span><b class="num">${esc(t.code)}</b> <span class="mute">${esc(t.name || '')}</span></span><span><button class="btn ghost" data-qr="${esc(t.code)}">QR</button> <a class="btn" href="?t=${encodeURIComponent(t.code)}">Open</a></span></div>`).join('') : '';
}
$('#myTables').addEventListener('click', e => { const b = e.target.closest('[data-qr]'); if (b) openInvite(b.dataset.qr, true); });
$('#newTableBtn').onclick = () => {
  const code = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => ROOM_ABC[b % ROOM_ABC.length]).join('');
  rememberTable(code, '');
  openInvite(code, true);
};
function rememberTable(code, name) {
  const mt = store.get('ct-tables', []).filter(t => t.code !== code);
  mt.unshift({ code, name }); store.set('ct-tables', mt.slice(0, 8));
}
$('#codeGo').onclick = () => {
  const c = $('#codeIn').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length < 4) return toast('Type the code under the QR');
  location.href = '?t=' + c;
};
$('#codeIn').addEventListener('keydown', e => { if (e.key === 'Enter') $('#codeGo').click(); });
$('#localBtn').onclick = () => startLocal();

/* =====================================================================
   PROFILE (name + avatar), used on setup and join
   ===================================================================== */
function profileHTML(prefix) {
  const taken = new Set(S ? E.seated(S).filter(p => p.id !== me || ui.addingLocal).map(p => p.av) : []);
  if (!prof.av || taken.has(prof.av)) prof.av = E.AVATARS.find(a => !taken.has(a)) || E.AVATARS[0];
  return `<label>Your name<input id="${prefix}Nm" maxlength="14" autocomplete="nickname" placeholder="e.g. Sam" value="${esc(prof.name)}"></label>
  <h3>Pick a look</h3><div class="avgrid" id="${prefix}Av">${E.AVATARS.map(a => `<button type="button" data-av="${a}" class="${a === prof.av ? 'on' : ''}" ${taken.has(a) ? 'style="opacity:.3"' : ''} aria-label="Avatar ${a}">${a}</button>`).join('')}</div>`;
}
function bindProfile(prefix, onChange) {
  const nm = $('#' + prefix + 'Nm');
  nm.oninput = () => { prof.name = nm.value.trim(); if (!ui.addingLocal) store.set('ct-prof', prof); onChange && onChange(); };
  $('#' + prefix + 'Av').onclick = e => {
    const b = e.target.closest('[data-av]'); if (!b) return;
    prof.av = b.dataset.av; if (!ui.addingLocal) store.set('ct-prof', prof);
    $$('#' + prefix + 'Av button').forEach(x => x.classList.toggle('on', x === b)); snd.click(); onChange && onChange();
  };
}

/* =====================================================================
   SETUP (host)
   ===================================================================== */
function showSetup() {
  const prev = S && S.cfg;
  if (prev) {
    $('#sName').value = prev.name; $('#sStart').value = prev.start; $('#sSb').value = prev.sb; $('#sBb').value = prev.bb;
    $('#sRebuys').checked = prev.rebuys; $('#sCash').value = prev.cash || '';
    setRadio('#sLevel', prev.levelMins); setRadio('#sSeats', prev.seats);
  }
  const stale = S && S.status === 'live';
  $('#resumeBox').classList.toggle('hide', !stale || ui.local);
  if (stale) {
    const ago = Math.round((Date.now() - S.ts) / 3600e3);
    $('#resumeTxt').textContent = `There’s an unfinished game from ${ago >= 24 ? Math.round(ago / 24) + ' day(s)' : ago + ' hour(s)'} ago with ${E.seated(S).length} players. Pick it up, or start fresh below.`;
  }
  $('#setupSub').textContent = ui.local
    ? 'Set up the table, then add everyone’s names. Pass the phone to whoever’s turn it is.'
    : 'You’re the first one here. Set up the table, then friends scan the same QR code to join.';
  $('#hostProfile').innerHTML = profileHTML('h');
  bindProfile('h');
  show('setup');
}
function setRadio(sel, v) { $$(sel + ' button').forEach(b => b.classList.toggle('on', +b.dataset.v === +v)); }
$$('.pills.radio').forEach(g => g.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; g.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); snd.click(); }));
$$('.pills[data-for]').forEach(g => g.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; snd.click();
  if (g.dataset.for === 'sStart') $('#sStart').value = b.textContent;
  else { const [a, c] = b.textContent.split('/'); $('#sSb').value = a; $('#sBb').value = c; }
}));
$('#resumeBtn').onclick = () => {
  if (mine()) { dispatch('host', { pid: me, claim: true }); enterGame(); }
  else showJoin();
};
$('#setupGo').onclick = () => {
  const name = prof.name || $('#hNm').value.trim();
  const playing = $('#sPlaying').checked;
  if (playing && !name) { toast('Type your name first'); $('#hNm').focus(); return; }
  const cfg = {
    name: $('#sName').value.trim() || 'Poker night',
    start: Math.max(1, +$('#sStart').value | 0 || 1000),
    sb: Math.max(0, +$('#sSb').value | 0), bb: Math.max(1, +$('#sBb').value | 0 || 10),
    levelMins: +($('#sLevel .on')?.dataset.v || 0), seats: +($('#sSeats .on')?.dataset.v || 9),
    rebuys: $('#sRebuys').checked, cash: Math.max(0, +$('#sCash').value || 0),
  };
  if (cfg.sb > cfg.bb) { toast('The small blind can’t be bigger than the big blind'); return; }
  prof.name = name; store.set('ct-prof', prof);
  dispatch('setup', playing ? { cfg, name, av: prof.av, seat: 0 } : { cfg, name: name || 'Host' });
  if (net) net.presence();
  if (room) rememberTable(room, cfg.name);
  if (ui.local) { ui.addingLocal = true; prof = { name: '', av: '' }; showJoin(); return; }
  enterGame();
  setTimeout(() => { if (isHost() && ui.screen === 'game' && $('#modal').classList.contains('hide')) openInvite(room); }, 700);
};

/* =====================================================================
   JOIN (pick seat)
   ===================================================================== */
function showJoin() {
  ui.pick = null;
  const p = mine();
  if (p && !ui.addingLocal) ui.pick = p.seat;
  $('#joinTitle').textContent = ui.addingLocal ? 'Add players' : p ? 'Your seat' : 'Take a seat';
  $('#joinProfile').innerHTML = profileHTML('j');
  bindProfile('j', updateJoinBtn);
  $('#watchBtn').textContent = ui.addingLocal ? 'Done, start playing' : 'Just watch (use this screen as the table)';
  $('#watchBtn').classList.toggle('hide', !!p && !ui.addingLocal);
  show('join');
  renderJoin();
}
function renderJoin() {
  if (!S) return;
  const host = E.byId(S, S.host);
  $('#joinSub').textContent = ui.addingLocal
    ? `${E.seated(S).length} at the table. Add each player, then start.`
    : `${S.cfg.name} · ${fmt(S.cfg.start)} chips · blinds ${E.blinds(S).sb}/${E.blinds(S).bb}${host ? ' · host ' + host.name : ''}`;
  const N = S.cfg.seats, el = $('#seatPicker');
  let h = '<div class="felt"></div>';
  for (let k = 0; k < N; k++) {
    const p = E.seated(S).find(q => q.seat === k);
    const [x, y] = seatXY(k, N, 0, 0.42, 0.40);
    if (p && !(p.id === me && !ui.addingLocal)) h += `<div class="seat" style="left:${x}%;top:${y}%"><div class="av">${esc(p.av)}</div><div class="nm">${esc(p.name)}</div></div>`;
    else h += `<button class="slot pickable ${ui.pick === k ? 'chosen' : ''}" data-k="${k}" style="left:${x}%;top:${y}%" aria-label="Seat ${k + 1}">${ui.pick === k ? esc(prof.av) : '+'}</button>`;
  }
  el.innerHTML = h;
  if (ui.pick != null && E.seated(S).some(q => q.seat === ui.pick && (q.id !== me || ui.addingLocal))) { ui.pick = null; toast('Someone just took that seat'); }
  updateJoinBtn();
}
function updateJoinBtn() {
  const b = $('#joinGo');
  b.disabled = ui.pick == null || !prof.name;
  b.textContent = ui.pick == null ? 'Tap an empty seat' : !prof.name ? 'Type your name' : ui.addingLocal ? `Add ${prof.name}` : mine() ? 'Save' : `Sit down`;
}
$('#seatPicker').addEventListener('click', e => {
  const b = e.target.closest('[data-k]'); if (!b) return;
  ui.pick = +b.dataset.k; snd.click(); buzz(10); renderJoin();
});
$('#joinGo').onclick = () => {
  if (ui.pick == null) return;
  if (ui.addingLocal) {
    const ok = dispatch('sit', { pid: 'g_' + rid(8), name: prof.name, av: prof.av, seat: ui.pick });
    if (ok) { prof = { name: '', av: '' }; ui.pick = null; showJoin(); setTimeout(() => $('#jNm').focus(), 50); }
    return;
  }
  if (dispatch('sit', { pid: me, name: prof.name, av: prof.av, seat: ui.pick })) {
    store.set('ct-prof', prof); net && net.presence(); enterGame();
  }
};
$('#watchBtn').onclick = () => {
  if (ui.addingLocal) { ui.addingLocal = false; prof = store.get('ct-prof', prof); enterGame(); return; }
  ui.watch = true; document.body.classList.add('watch'); enterGame();
};

/* =====================================================================
   GAME TABLE
   ===================================================================== */
function seatXY(k, N, myk, rx = 0.37, ry = 0.41) {
  const a = Math.PI / 2 + (k - myk) * 2 * Math.PI / N;
  return [50 + Math.cos(a) * rx * 100, 50 + Math.sin(a) * ry * 100, a];
}
function enterGame() { show('game'); if (!ui.local) net && net.presence(); }

const seatEls = new Map();
function mySlot() { const p = mine(); return ui.local ? (E.byId(S, S.turn)?.seat ?? E.byId(S, S.host)?.seat ?? 0) : p ? p.seat : 0; }
function anchor(p, kind) {
  // screen coordinates for a player's seat / bet spot, or the pot
  const r = $('#tableArea').getBoundingClientRect();
  if (kind === 'pot') { const pr = $('#potPile').getBoundingClientRect(); return { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 || r.top + r.height * 0.5 }; }
  const [x, y] = seatXY(p.seat, S.cfg.seats, mySlot(), kind === 'bet' ? 0.23 : 0.37, kind === 'bet' ? 0.27 : 0.41);
  return { x: r.left + r.width * x / 100, y: r.top + r.height * y / 100 };
}

function render(o, n) {
  if (!n) return;
  if (ui.screen !== 'game') return;
  const N = n.cfg.seats, myk = mySlot();
  const active = E.handActive(n);
  const b = E.blinds(n);
  $('#tName').textContent = n.cfg.name;
  updateClock();
  // seats
  $('#tableArea').classList.toggle('crowd', E.seated(n).length >= 7 || N >= 9 && innerWidth < 400);
  const ids = new Set();
  const winners = new Set(n.street === 'idle' && n.last ? n.last.ids : []);
  const selecting = n.street === 'showdown' ? (n.pots.find(pt => !pt.won)?.el || []) : [];
  for (const p of n.players) {
    ids.add(p.id);
    let el = seatEls.get(p.id);
    if (!el) {
      el = document.createElement('div'); el.className = 'seat'; el.dataset.id = p.id;
      el.innerHTML = '<div class="av"><span class="emo"></span><i class="ring"></i><b class="dot"></b><span class="tagb empty"></span></div><div class="nm"></div><div class="st num"></div>';
      const bet = document.createElement('div'); bet.className = 'bet'; bet.dataset.id = p.id; el._bet = bet;
      $('#seats').append(bet, el); seatEls.set(p.id, el);
      el._stack = p.stack;
    }
    const [x, y] = seatXY(p.seat, N, myk);
    el.style.left = x + '%'; el.style.top = y + '%';
    el.querySelector('.emo').textContent = p.av;
    el.querySelector('.nm').textContent = p.name;
    const tag = el.querySelector('.tagb');
    let t = '', cls = '';
    if (p.gone) t = 'LEFT';
    else if (active && p.inHand && p.folded) t = 'FOLD';
    else if (active && p.allIn) t = 'ALL IN';
    else if (active && !p.inHand) t = p.out ? 'AWAY' : 'NEXT HAND';
    else if (!active && p.out) t = 'AWAY';
    else if (!active && p.stack === 0) t = 'BUST';
    else if (active && n.street === 'preflop' && p.id === n.sbId) { t = 'SB'; cls = 'blind'; }
    else if (active && n.street === 'preflop' && p.id === n.bbId) { t = 'BB'; cls = 'blind'; }
    tag.textContent = t; tag.className = 'tagb ' + (t ? cls : 'empty');
    el.classList.toggle('me', p.id === me && !ui.local);
    el.classList.toggle('turn', n.turn === p.id);
    el.classList.toggle('fold', active && p.inHand && p.folded);
    el.classList.toggle('out', (active && !p.inHand) || (!active && p.out) || p.gone);
    el.classList.toggle('offline', !ui.local && !isOnline(p.id) && !isGuest(p.id));
    el.classList.toggle('guest', isGuest(p.id) || ui.local);
    el.classList.toggle('pick', selecting.includes(p.id));
    el.classList.toggle('sel', selecting.includes(p.id) && ui.sel.includes(p.id));
    if (winners.has(p.id) && o && o.street !== 'idle') { el.classList.remove('winner'); void el.offsetWidth; el.classList.add('winner'); }
    // stack number counts up/down
    tween(el.querySelector('.st'), el._stack, p.stack); el._stack = p.stack;
    // bet pile
    const ghost = (p.id === controlledActor()?.id) && ui.add > 0 && n.turn === p.id;
    const shown = ghost ? p.bet + ui.add : p.bet;
    const [bx, by] = seatXY(p.seat, N, myk, 0.23, 0.27);
    el._bet.style.left = bx + '%'; el._bet.style.top = by + '%';
    el._bet.classList.toggle('ghost', ghost);
    el._bet.innerHTML = shown > 0 ? `<div class="pile">${pileHTML(shown, 3)}</div><div class="amt">${fmt(shown)}</div>` : '';
  }
  for (const [id, el] of seatEls) if (!ids.has(id)) { el._bet.remove(); el.remove(); seatEls.delete(id); }
  // dealer button
  const d = n.players.find(p => p.seat === n.dseat);
  const db = $('#dbtn');
  if (d && n.hand > 0) {
    const [, , a] = seatXY(d.seat, N, myk);
    const ang = a + (Math.cos(a) > 0.3 ? -0.45 : 0.45);
    db.style.left = (50 + Math.cos(ang) * 30) + '%'; db.style.top = (50 + Math.sin(ang) * 33) + '%';
    db.classList.remove('hide');
  } else db.classList.add('hide');
  // pot + center text
  const collected = E.potCollected(n), total = E.isBetting(n) ? E.potTotal(n) : collected;
  $('#potPile').innerHTML = pileHTML(collected, 5);
  const pa = $('#potAmt'), ptxt = total ? 'POT ' + fmt(total) : '';
  if (pa.textContent !== ptxt) { pa.textContent = ptxt; pa.classList.remove('bump'); void pa.offsetWidth; pa.classList.add('bump'); }
  const dealer = d ? d.name : '';
  const st = { idle: n.hand ? '' : 'READY', preflop: 'PRE-FLOP', flop: 'FLOP', turn: 'TURN', river: 'RIVER', showdown: 'SHOWDOWN' }[n.street] || '';
  const hint = {
    idle: n.hand ? '' : 'Waiting for the first deal',
    preflop: `${dealer} deals 2 cards to everyone`, flop: `${dealer}: burn 1, flip 3`, turn: `${dealer}: burn 1, flip 1`, river: `${dealer}: burn 1, flip the last card`,
    showdown: n.runout ? 'Everyone’s all in! Deal out the board, then flip' : 'Flip your cards',
  }[n.street] || '';
  const stamp = $('#stamp');
  if (stamp.textContent !== st) { stamp.textContent = st; stamp.classList.remove('pop'); void stamp.offsetWidth; stamp.classList.add('pop'); }
  $('#hint').textContent = hint;
  renderSheet(o, n);
  if (o) runFx(o, n);
}

function tween(el, from, to) {
  if (from === to || from == null || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), dur = 600;
  const step = t => { const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(Math.round(from + (to - from) * e)); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}

function updateClock() {
  if (!S || ui.screen !== 'game') return;
  const b = E.blinds(S);
  let txt = `Blinds ${fmt(b.sb)}/${fmt(b.bb)}`;
  if (S.cfg.levelMins) {
    if (S.paused) txt += ' · <span class="clock">paused</span>';
    else if (!S.levelAt) txt += ` · up every ${S.cfg.levelMins} min`;
    else {
      const left = S.levelAt + S.cfg.levelMins * 60000 - Date.now();
      const nb = E.blindsAt(S.cfg, (S.level || 0) + 1);
      txt += left <= 0 ? ` · <span class="clock">${nb.sb}/${nb.bb} next hand</span>` : ` · up in <span class="clock">${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}</span>`;
    }
  }
  $('#tSub').innerHTML = txt;
}
setInterval(updateClock, 1000);

/* ---------------- animations ---------------- */
function fly(from, to, amount, delay = 0, opts = {}) {
  if (!from || !to || amount <= 0) return;
  const layer = $('#fx');
  const list = chipsFor(amount, opts.max || 6);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  list.forEach((d, i) => {
    const el = document.createElement('div'); el.className = 'fchip'; el.innerHTML = chipSVG(d);
    layer.append(el);
    const jx = (Math.random() - 0.5) * 14, jy = (Math.random() - 0.5) * 10;
    const mx = (from.x + to.x) / 2, my = Math.min(from.y, to.y) - 50 - Math.random() * 30;
    const anim = el.animate([
      { transform: `translate(${from.x}px,${from.y}px) scale(.9) rotate(0deg)`, opacity: 0.4 },
      { transform: `translate(${mx}px,${my}px) scale(1.2) rotate(${180 + i * 40}deg)`, opacity: 1, offset: 0.45 },
      { transform: `translate(${to.x + jx}px,${to.y + jy}px) scale(.85) rotate(${360 + i * 60}deg)`, opacity: 1 },
    ], { duration: reduce ? 1 : 520 + Math.random() * 120, delay: delay + i * 70, easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'both' });
    anim.onfinish = () => { snd.click(0.8); el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' }).onfinish = () => el.remove(); };
  });
}
function floatText(at, txt, cls = 'plus') {
  if (!at) return;
  const el = document.createElement('div'); el.className = cls; el.innerHTML = txt;
  el.style.left = at.x + 'px'; el.style.top = at.y + 'px';
  $('#fx').append(el);
  el.animate([{ transform: 'translate(-50%,-30%) scale(.6)', opacity: 0 }, { transform: 'translate(-50%,-90%) scale(1.15)', opacity: 1, offset: .25 }, { transform: 'translate(-50%,-180%) scale(1)', opacity: 0 }], { duration: 1600, easing: 'ease-out', fill: 'forwards' }).onfinish = () => el.remove();
}
function banner(html, ms = 2200) {
  const el = document.createElement('div'); el.className = 'banner'; el.innerHTML = html; $('#fx').append(el);
  el.animate([{ transform: 'translate(-50%,-50%) scale(2.5)', opacity: 0 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: .15 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: .85 }, { transform: 'translate(-50%,-70%) scale(.9)', opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.2,1.2,.4,1)', fill: 'forwards' }).onfinish = () => el.remove();
}
function burst(at) {
  if (!at || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (let i = 0; i < 14; i++) {
    const el = document.createElement('div'); el.className = 'fchip'; el.innerHTML = chipSVG([5, 25, 100, 500, 1000][i % 5]);
    $('#fx').append(el);
    const a = Math.random() * Math.PI * 2, r = 60 + Math.random() * 90;
    el.animate([{ transform: `translate(${at.x}px,${at.y}px) scale(.3)`, opacity: 1 }, { transform: `translate(${at.x + Math.cos(a) * r}px,${at.y + Math.sin(a) * r - 40}px) scale(.8) rotate(${Math.random() * 720}deg)`, opacity: 1, offset: .6 }, { transform: `translate(${at.x + Math.cos(a) * r * 1.2}px,${at.y + Math.sin(a) * r + 60}px) scale(.6)`, opacity: 0 }], { duration: 1200 + Math.random() * 400, easing: 'cubic-bezier(.2,.8,.4,1)', fill: 'forwards' }).onfinish = () => el.remove();
  }
}

function runFx(o, n) {
  if (!o || o.gid !== n.gid) return;
  const streetChanged = o.street !== n.street || o.hand !== n.hand;
  const potAt = anchor(null, 'pot');
  let wonAny = false;
  for (const p of n.players) {
    const op = E.byId(o, p.id); if (!op) continue;
    const d = p.stack - op.stack;
    const seatAt = anchor(p, 'seat'), betAt = anchor(p, 'bet');
    if (d < 0) {
      const toBet = E.isBetting(n) && p.bet > 0 && (n.street === o.street || n.hand !== o.hand);
      fly(seatAt, toBet ? betAt : potAt, -d);
    }
    if (streetChanged && op.bet > 0 && o.hand === n.hand) fly(anchor(op, 'bet'), potAt, op.bet, 120);
    if (d > 0) {
      const fromPot = E.handActive(o) || o.street !== n.street;
      if (fromPot) { fly(potAt, seatAt, d, 500, { max: 8 }); setTimeout(() => floatText(seatAt, '+' + fmt(d)), 700); wonAny = wonAny || o.street !== 'idle'; }
      else floatText(seatAt, '+' + fmt(d));
    }
    if (n.lastAct && n.lastAct !== o.lastAct && n.lastAct.pid === p.id && n.lastAct.kind === 'fold' && o.rev + 1 === n.rev) snd.fold();
  }
  // the last pot was paid out
  if (n.street === 'idle' && o.street !== 'idle' && n.last && n.last.ids.length) {
    const names = n.last.ids.map(id => E.byId(n, id)?.name).filter(Boolean);
    const w = E.byId(n, n.last.ids[0]);
    setTimeout(() => {
      snd.win(); buzz([40, 30, 40]);
      banner(`${esc(names.join(' & '))}<small>${names.length > 1 ? 'split' : 'wins'} ${fmt(n.last.amt)}${n.last.fold ? ' · everyone folded' : ''}</small>`);
      if (w) burst(anchor(w, 'seat'));
    }, 500);
  }
  if (n.street !== o.street && ['flop', 'turn', 'river'].includes(n.street)) buzz(15);
  // my turn now
  const act = controlledActor();
  if (n.turn && n.turn !== o.turn && act && act.id === n.turn) {
    ui.lastTurnAt = Date.now();
    snd.turn(); buzz([30, 50, 30]);
    if (document.hidden) flashTitle();
  }
}
let titleTimer = null;
function flashTitle() {
  clearInterval(titleTimer); let k = 0;
  titleTimer = setInterval(() => { document.title = k++ % 2 ? 'Chip Table' : '🔔 Your turn!'; if (!document.hidden) { clearInterval(titleTimer); document.title = 'Chip Table'; } }, 900);
}

/* =====================================================================
   ACTION SHEET
   ===================================================================== */
function controlledActor() {
  if (!S || !S.turn || !E.isBetting(S)) return null;
  const p = E.byId(S, S.turn); if (!p) return null;
  if (ui.local || p.id === me || isGuest(p.id) || ui.actFor === p.id) return p;
  return null;
}
let sheetKey = '';
function renderSheet(o, n) {
  const sh = $('#sheet');
  if (ui.watch) { sh.innerHTML = ''; return; }
  if (sh.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && o && o.turn === n.turn) return;
  const actor = controlledActor();
  const key = [n.street, n.turn, actor?.id, n.hand].join('|');
  const changed = key !== sheetKey; sheetKey = key;
  if (changed && !(actor && ui.add > 0 && o && o.turn === n.turn)) ui.add = 0;
  if (changed) { ui.foldArm = 0; if (n.street !== 'showdown') ui.sel = []; }
  sh.className = '';
  if (n.status !== 'live') sh.innerHTML = closedSheet(n);
  else if (actor) { sh.innerHTML = turnSheet(n, actor); sh.classList.add('mine'); }
  else if (n.street === 'showdown') sh.innerHTML = showdownSheet(n);
  else if (E.isBetting(n)) sh.innerHTML = waitSheet(n);
  else sh.innerHTML = idleSheet(n);
  if (changed && actor) { sh.classList.remove('slide'); void sh.offsetWidth; sh.classList.add('slide'); }
  if (actor) updateBetUI();
}
function meLine(n) {
  const p = mine();
  if (ui.local) return `<div class="who">Pass the phone<small>${E.seated(n).length} players at the table</small></div>`;
  if (!p) return `<div class="who">You’re watching<small>${isHost() ? 'You’re the host' : ''}</small></div><button class="btn gold" data-do="sit">Take a seat</button>`;
  const busted = p.stack === 0 && !(E.handActive(n) && p.inHand && !p.folded);
  return `<div class="who">${esc(p.av)} ${esc(p.name)}${isHost() ? ' <small style="display:inline">· host</small>' : ''}<small>${p.out ? 'Sitting out' : busted ? 'Out of chips' : p.rb ? `Rebuy of ${fmt(p.rb)} after this hand` : E.handActive(n) && !p.inHand ? 'You’re in from the next hand' : E.handActive(n) && p.folded ? 'You folded' : ''}</small></div>
    ${busted && (n.cfg.rebuys || isHost()) ? `<button class="btn gold" data-do="rebuy">Rebuy ${fmt(n.cfg.start)}</button>` : ''}
    <div class="mystack"><span class="num">${fmt(p.stack)}</span><small>your chips</small></div>`;
}
function waitSheet(n) {
  const t = E.byId(n, n.turn);
  const canPlayFor = t && (isHost() || !isOnline(t.id));
  return `<div class="srow">${meLine(n)}</div>
  <div class="srow"><div class="who">Waiting for <b>${esc(t?.av)} ${esc(t?.name)}</b>${n.cb - (t?.bet || 0) > 0 ? `<small>${fmt(n.cb - (t?.bet || 0))} to call</small>` : '<small>can check or bet</small>'}</div>
  ${t && !isGuest(t.id) && isOnline(t.id) ? `<button class="btn ghost" data-do="nudge">Nudge</button>` : ''}
  ${canPlayFor ? `<button class="btn ghost" data-do="actfor">Play for ${esc(t.name)}</button>` : ''}</div>`;
}
function idleSheet(n) {
  const enough = E.seated(n).filter(p => p.stack > 0 && !p.out).length >= 2;
  const canDeal = !!mine() || isHost() || ui.local;
  const nd = n.nextDealer ? E.byId(n, n.nextDealer) : E.nextFrom(n, n.dseat, p => p.stack > 0 && !p.out && !p.gone);
  return `<div class="srow">${meLine(n)}</div>
  ${canDeal ? `<div class="srow"><button class="btn gold big" data-do="deal" ${enough ? '' : 'disabled'}>${enough ? (n.hand ? 'Deal next hand' : 'Deal first hand') : 'Waiting for players…'}</button></div>
  <div class="srow"><small class="mute" style="flex:1;text-align:center">${enough && nd ? `${esc(nd.name)} deals · blinds ${E.blinds(n).sb}/${E.blinds(n).bb}` : 'Friends scan the same QR code to join'}</small></div>` : ''}`;
}
function showdownSheet(n) {
  const pi = n.pots.findIndex(pt => !pt.won); const pt = n.pots[pi];
  if (!pt) return '';
  const many = n.pots.filter(x => x.el.length > 1).length > 1;
  const sel = ui.sel.filter(id => pt.el.includes(id));
  const names = sel.map(id => E.byId(n, id)?.name);
  return `<div class="srow"><div class="who"><b>Who won${many ? (pi === 0 ? ' the main pot' : ` side pot ${pi}`) : ''}?</b><small>Tap the winner on the table. Tap two or more to split.</small></div></div>
  <div class="potline"><span class="num">${fmt(pt.amt)}</span> <span class="names">· between ${pt.el.map(id => esc(E.byId(n, id)?.name)).join(', ')}</span></div>
  <div class="winners" style="margin-top:8px">${pt.el.map(id => { const p = E.byId(n, id); return `<button class="btn ${sel.includes(id) ? 'gold' : ''}" data-win="${esc(id)}" style="flex:1 1 30%">${esc(p.av)} ${esc(p.name)}</button>`; }).join('')}</div>
  <div class="srow"><button class="btn gold big" data-do="award" ${sel.length ? '' : 'disabled'}>${sel.length ? (sel.length > 1 ? `Split ${fmt(pt.amt)} (${names.length} ways)` : `Pay ${fmt(pt.amt)} to ${esc(names[0])}`) : 'Pick the winner'}</button></div>`;
}
function closedSheet(n) {
  return `<div class="srow"><div class="who"><b>Game over</b><small>Thanks for playing</small></div><button class="btn" data-do="ledger">Results</button><button class="btn gold" data-do="newgame">New game</button></div>`;
}
function turnSheet(n, p) {
  const owe = Math.min(n.cb - p.bet, p.stack);
  const d = E.denoms(E.blinds(n).sb, E.blinds(n).bb);
  const canRaise = p.bet + p.stack > n.cb && n.players.some(q => q !== p && E.canAct(q));
  const forOther = ui.local || p.id !== me;
  return `<div class="srow"><div class="who">${forOther ? `<b>${esc(p.av)} ${esc(p.name)}’s turn</b><small>${ui.local ? 'Pass the phone' : 'You’re playing for them'}</small>` : `<b>Your turn</b><small>${owe > 0 ? `${fmt(owe)} to call` : 'Nothing to call'}</small>`}</div>
    <div class="mystack"><span class="num" id="myStackNum">${fmt(p.stack)}</span><small>${forOther ? 'their' : 'your'} chips</small></div></div>
  ${canRaise ? `<div class="srow"><div class="amount" id="amountBox"><div><div class="lbl" id="amtLbl"></div><div class="val" id="amtVal"></div></div><div class="swipe" id="amtHint"></div></div></div>
  <div class="srow tray" id="tray">${d.map(v => `<button class="chipbtn" data-chip="${v}" aria-label="Add ${v}">${chipSVG(v)}</button>`).join('')}</div>
  <div class="srow quick"><button data-q="min">Min</button><button data-q="half">½ Pot</button><button data-q="pot">Pot</button><button data-q="all">All in</button><button class="clr" data-q="clr" aria-label="Clear">↺</button></div>` : ''}
  <div class="srow acts"><button class="btn fold" data-do="fold">Fold</button><button class="btn gold" id="primary" data-do="primary"></button></div>`;
}
function betMath() {
  const n = S, p = controlledActor(); if (!p) return null;
  const b = E.blinds(n), max = p.bet + p.stack, owe = Math.min(n.cb - p.bet, p.stack);
  const minTo = Math.min(max, n.cb === 0 ? Math.max(b.bb, 1) : n.cb + n.mr);
  const total = p.bet + ui.add;
  let pr;
  if (ui.add === 0) pr = owe > 0 ? { label: owe >= p.stack ? `All in ${fmt(p.stack)}` : `Call ${fmt(owe)}`, kind: 'call', allin: owe >= p.stack } : { label: 'Check', kind: 'check' };
  else if (ui.add >= p.stack) pr = { label: `All in ${fmt(max)}`, kind: max > n.cb ? 'raise' : 'call', to: max, allin: true };
  else if (total < n.cb) pr = { label: `${fmt(n.cb - total)} more to call`, off: true };
  else if (total === n.cb) pr = { label: `Call ${fmt(owe)}`, kind: 'call' };
  else if (total < minTo) pr = { label: `Min ${n.cb ? 'raise' : 'bet'} is ${fmt(minTo)}`, off: true };
  else pr = { label: n.cb ? `Raise to ${fmt(total)}` : `Bet ${fmt(total)}`, kind: 'raise', to: total };
  return { p, b, max, owe, minTo, total, pr };
}
function updateBetUI() {
  const m = betMath(); if (!m) return;
  const btn = $('#primary');
  if (btn) { btn.textContent = m.pr.label; btn.disabled = !!m.pr.off; btn.classList.toggle('allin', !!m.pr.allin); }
  const lbl = $('#amtLbl');
  if (lbl) {
    lbl.textContent = ui.add ? (S.cb ? 'Raise to' : 'Bet') : (m.owe > 0 ? 'Tap chips to raise' : 'Tap chips to bet');
    $('#amtVal').textContent = ui.add ? fmt(m.total) : (m.owe > 0 ? 'Call ' + fmt(m.owe) : 'Check');
    $('#amtHint').innerHTML = ui.add && !m.pr.off ? 'Swipe up<br>to throw ⬆' : 'Tap to<br>type';
  }
  $$('#tray .chipbtn').forEach(b => { b.disabled = ui.add >= m.p.stack; });
  const sn = $('#myStackNum'); if (sn) sn.textContent = fmt(m.p.stack - ui.add);
  // ghost pile on the felt
  const el = seatEls.get(m.p.id);
  if (el) {
    const shown = m.p.bet + ui.add;
    el._bet.classList.toggle('ghost', ui.add > 0);
    el._bet.innerHTML = shown > 0 ? `<div class="pile">${pileHTML(shown, 3)}</div><div class="amt">${fmt(shown)}</div>` : '';
  }
}
function setAdd(v, shake) {
  const m = betMath(); if (!m) return;
  const nv = Math.max(0, Math.min(m.p.stack, Math.round(v)));
  if (shake || nv !== v) { const a = $('#amountBox'); if (a && nv !== v && v > 0) { a.classList.remove('shake'); void a.offsetWidth; a.classList.add('shake'); buzz(40); } }
  ui.add = nv; updateBetUI();
}
function doPrimary(fromSwipe) {
  const m = betMath(); if (!m || m.pr.off) { buzz(60); return; }
  const pid = m.p.id;
  if (m.pr.kind === 'raise') dispatch('act', { pid, kind: 'raise', to: m.pr.to });
  else dispatch('act', { pid, kind: m.pr.kind });
  ui.add = 0; ui.actFor = null;
  if (fromSwipe) buzz(20);
}

$('#sheet').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !S) return;
  if (b.dataset.chip) {
    const v = +b.dataset.chip, m = betMath(); if (!m) return;
    if (ui.add >= m.p.stack) return setAdd(ui.add + v, true);
    // first chip on a facing bet: start from a call so the chips read as a raise
    const before = ui.add;
    setAdd(ui.add + v);
    if (ui.add > before) {
      const r = b.getBoundingClientRect();
      fly({ x: r.left + r.width / 2, y: r.top + r.height / 2 }, anchor(m.p, 'bet'), ui.add - before, 0, { max: 1 });
      buzz(8);
    }
    return;
  }
  if (b.dataset.q) {
    const m = betMath(); if (!m) return; snd.click();
    const pot = E.potTotal(S), unit = E.denoms(m.b.sb, m.b.bb)[0];
    const r = x => Math.max(m.minTo, Math.round(x / unit) * unit);
    const to = { min: m.minTo, half: r(S.cb + (pot + m.owe) / 2), pot: r(S.cb + pot + m.owe), all: m.max, clr: m.p.bet }[b.dataset.q];
    return setAdd(Math.min(m.max, to) - m.p.bet);
  }
  if (b.dataset.win) {
    const id = b.dataset.win; ui.sel = ui.sel.includes(id) ? ui.sel.filter(x => x !== id) : [...ui.sel, id];
    snd.click(); render(null, S); return;
  }
  const act = b.dataset.do;
  if (act === 'primary') return doPrimary();
  if (act === 'fold') {
    const m = betMath(); if (!m) return;
    if (m.owe === 0 && Date.now() - ui.foldArm > 2500) { ui.foldArm = Date.now(); b.textContent = 'Fold? Tap again'; b.classList.add('arm'); setTimeout(() => { if (b.isConnected) { b.textContent = 'Fold'; b.classList.remove('arm'); } }, 2500); return; }
    dispatch('act', { pid: m.p.id, kind: 'fold' }); ui.add = 0; ui.actFor = null; return;
  }
  if (act === 'deal') { if (dispatch('deal')) buzz(20); return; }
  if (act === 'award') { const pi = S.pots.findIndex(pt => !pt.won); const w = ui.sel.filter(id => S.pots[pi].el.includes(id)); if (dispatch('award', { pot: pi, winners: w })) ui.sel = []; return; }
  if (act === 'rebuy') return dispatch('rebuy', { pid: me });
  if (act === 'sit') return showJoin();
  if (act === 'actfor') { ui.actFor = S.turn; render(null, S); return; }
  if (act === 'nudge') { net && net.pub(net.topics.fx, { k: 'nudge', to: S.turn, from: prof.name }); toast('Nudged'); b.disabled = true; return; }
  if (act === 'ledger') return openLedger(true);
  if (act === 'newgame') { showSetup(); return; }
});
// tap on the amount to type it; swipe up to throw
let swipe = null;
$('#sheet').addEventListener('pointerdown', e => {
  const box = e.target.closest('#amountBox'); if (!box) return;
  swipe = { y: e.clientY, x: e.clientX, t: Date.now(), done: false };
});
$('#sheet').addEventListener('pointermove', e => {
  if (!swipe || swipe.done) return;
  const dy = e.clientY - swipe.y;
  const box = $('#amountBox'); if (box) box.style.transform = `translateY(${Math.min(0, dy) * 0.4}px)`;
  if (dy < -55 && ui.add > 0) {
    swipe.done = true; if (box) box.style.transform = '';
    const m = betMath(); if (m && !m.pr.off) { const r = box.getBoundingClientRect(); fly({ x: r.left + r.width / 2, y: r.top }, anchor(m.p, 'bet'), m.total, 0, { max: 5 }); }
    doPrimary(true);
  }
});
const endSwipe = e => {
  if (!swipe) return; const s = swipe; swipe = null;
  const box = $('#amountBox'); if (box) box.style.transform = '';
  if (!s.done && Math.abs(e.clientY - s.y) < 8 && Math.abs(e.clientX - s.x) < 8 && e.target.closest('#amountBox')) editAmount();
};
$('#sheet').addEventListener('pointerup', endSwipe);
$('#sheet').addEventListener('pointercancel', () => { swipe = null; const box = $('#amountBox'); if (box) box.style.transform = ''; });
function editAmount() {
  const m = betMath(); if (!m) return;
  const val = $('#amtVal'); if (!val || val.querySelector('input')) return;
  val.innerHTML = `<input type="number" inputmode="numeric" id="amtIn" min="${m.minTo}" max="${m.max}" value="${ui.add ? m.total : m.minTo}" aria-label="${S.cb ? 'Raise to' : 'Bet'}">`;
  $('#amtLbl').textContent = (S.cb ? 'Raise to' : 'Bet') + ` (${fmt(m.minTo)}–${fmt(m.max)})`;
  const inp = $('#amtIn'); inp.focus(); inp.select();
  const done = () => { const v = +inp.value; setAdd(v ? Math.min(v, m.max) - m.p.bet : 0); };
  inp.addEventListener('blur', done);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { inp.blur(); } });
}

/* =====================================================================
   SEATS: tapping a seat in showdown picks the winner
   ===================================================================== */
$('#seats').addEventListener('click', e => {
  const el = e.target.closest('.seat'); if (!el || !S) return;
  const id = el.dataset.id;
  if (S.street === 'showdown') {
    const pt = S.pots.find(p => !p.won);
    if (pt && pt.el.includes(id)) { ui.sel = ui.sel.includes(id) ? ui.sel.filter(x => x !== id) : [...ui.sel, id]; snd.click(); buzz(10); render(null, S); }
    return;
  }
  const p = E.byId(S, id);
  if (p) toast(`${p.av} ${p.name}: ${fmt(p.stack)} chips${p.bet ? ` · ${fmt(p.bet)} bet` : ''}${!ui.local && !isGuest(id) && !isOnline(id) ? ' · offline' : ''}`);
});

/* =====================================================================
   MODALS
   ===================================================================== */
function modal(html, onClick) {
  $('#modalBox').innerHTML = html; $('#modal').classList.remove('hide');
  $('#modalBox').onclick = e => { const b = e.target.closest('[data-close]'); if (b) return closeModal(); onClick && onClick(e); };
}
function closeModal() { $('#modal').classList.add('hide'); $('#modalBox').innerHTML = ''; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
const head = t => `<div class="mhead"><h2>${t}</h2><button class="icon" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`;

function qrCanvas(text, scale = 10) {
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount(), pad = 2, cv = document.createElement('canvas');
  cv.width = cv.height = (n + pad * 2) * scale;
  const x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.fillStyle = '#0a2a1c';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) x.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
  return cv;
}
function posterPNG(code, url) {
  const qr = qrCanvas(url, 12), W = 900, H = 1200, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d');
  const g = x.createRadialGradient(W / 2, H / 2, 50, W / 2, H / 2, 800); g.addColorStop(0, '#1a7a4a'); g.addColorStop(1, '#072b19');
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  x.fillStyle = '#f5c542'; x.textAlign = 'center'; x.font = '96px Bungee, sans-serif'; x.fillText('CHIP TABLE', W / 2, 150);
  x.fillStyle = '#fff'; x.font = '600 40px Outfit, sans-serif'; x.fillText('Scan to join the table', W / 2, 220);
  const s = 660; x.fillStyle = '#fff'; x.beginPath(); x.roundRect ? x.roundRect((W - s) / 2 - 20, 270, s + 40, s + 40, 30) : x.rect((W - s) / 2 - 20, 270, s + 40, s + 40); x.fill();
  x.imageSmoothingEnabled = false; x.drawImage(qr, (W - s) / 2, 290, s, s);
  x.fillStyle = '#f5c542'; x.font = '84px Bungee, sans-serif'; x.fillText(code, W / 2, 1080);
  x.fillStyle = '#cfe6d8'; x.font = '500 30px Outfit, sans-serif'; x.fillText('First to scan is the host', W / 2, 1140);
  return cv.toDataURL('image/png');
}
function openInvite(code = room, fromLanding = false) {
  const url = tableUrl(code);
  modal(`${head(fromLanding ? 'Your table’s QR code' : 'Invite players')}
    <p class="mute" style="margin:0">${fromLanding ? 'Save it, print it or screenshot it. Scan it at every game night: the first person to scan is the host, everyone else joins.' : 'Friends scan this with their phone camera to join. No app, no account.'}</p>
    <div class="qrwrap" id="qrHere"></div>
    <div class="code">${esc(code)}</div>
    <p class="mute" style="text-align:center;margin:0;font-size:13px;word-break:break-all">${esc(url)}</p>
    <div class="cols2"><button class="btn" id="qrSave">Save QR image</button><button class="btn" id="qrShare">Share link</button></div>
    ${fromLanding ? `<a class="btn gold big" style="margin-top:12px;text-decoration:none" href="?t=${encodeURIComponent(code)}">Open the table now</a>` : ''}`);
  $('#qrHere').append(qrCanvas(url));
  $('#qrSave').onclick = () => {
    const a = document.createElement('a'); a.href = posterPNG(code, url); a.download = `chip-table-${code}.png`; document.body.append(a); a.click(); a.remove();
    toast('Saved. Print it or keep it in your photos');
  };
  $('#qrShare').onclick = async () => {
    try { if (navigator.share) { await navigator.share({ title: 'Join my poker table', text: 'Tap to grab a seat at my table', url }); return; } } catch { return; }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { toast(url, 6000); }
  };
}
$('#inviteBtn').onclick = () => ui.local ? toast('One-phone mode: just pass the phone around') : openInvite();

$('#menuBtn').onclick = () => {
  const p = mine(), host = isHost();
  const hostOff = S && !ui.local && S.host !== me && !isOnline(S.host) && !isGuest(S.host);
  modal(`${head(esc(S.cfg.name))}<div class="menu">
    ${!ui.local ? '<button data-m="invite"><span class="e">📱</span>Invite players (QR code)</button>' : ''}
    <button data-m="ledger"><span class="e">📊</span>Chip counts &amp; settle up</button>
    <button data-m="log"><span class="e">📜</span>Hand history</button>
    ${S.undo ? `<button data-m="undo"><span class="e">↩️</span>Undo ${esc(S.undo.label)}</button>` : ''}
    ${p && !ui.local ? `<button data-m="rebuy"><span class="e">💰</span>Rebuy ${fmt(S.cfg.start)} chips</button>` : ''}
    ${p && !ui.local ? `<button data-m="sitout"><span class="e">${p.out ? '▶️' : '⏸️'}</span>${p.out ? 'I’m back, deal me in' : 'Sit out for a bit'}</button>` : ''}
    ${p && !ui.local ? '<button data-m="seat"><span class="e">🪑</span>Change seat, name or look</button>' : ''}
    ${host || ui.local ? '<button data-m="host"><span class="e">🎩</span>Host controls</button>' : ''}
    ${hostOff ? '<button data-m="claim"><span class="e">👑</span>Host is offline: become host</button>' : ''}
    <button data-m="sound"><span class="e">${ui.sound ? '🔊' : '🔇'}</span>Sound ${ui.sound ? 'on' : 'off'}</button>
    <button data-m="watch"><span class="e">🖥️</span>${ui.watch ? 'Back to my seat' : 'Table screen mode (for a tablet in the middle)'}</button>
    ${p && !ui.local ? '<button data-m="leave" class="danger"><span class="e">🚪</span>Leave the table</button>' : ''}
    ${ui.local ? '<button data-m="exitlocal" class="danger"><span class="e">🚪</span>Close this table</button>' : ''}
  </div>`, e => {
    const b = e.target.closest('[data-m]'); if (!b) return;
    const m = b.dataset.m;
    if (m === 'invite') return openInvite();
    if (m === 'ledger') return openLedger();
    if (m === 'log') return openLog();
    if (m === 'undo') { closeModal(); return confirmBox(`Undo ${esc(S.undo.label)}?`, 'Undo', () => dispatch('undo')); }
    if (m === 'rebuy') { closeModal(); return dispatch('rebuy', { pid: me }); }
    if (m === 'sitout') { closeModal(); return dispatch('sitout', { pid: me, out: !p.out }); }
    if (m === 'seat') { closeModal(); return showJoin(); }
    if (m === 'host') return openHost();
    if (m === 'claim') { closeModal(); return dispatch('host', { pid: me, claim: true }); }
    if (m === 'sound') { ui.sound = !ui.sound; store.set('ct-sound', ui.sound); closeModal(); toast(ui.sound ? 'Sound on' : 'Sound off'); return; }
    if (m === 'watch') { ui.watch = !ui.watch; document.body.classList.toggle('watch', ui.watch); closeModal(); if (!ui.watch && !mine()) showJoin(); else render(null, S); return; }
    if (m === 'leave') { closeModal(); return confirmBox('Leave the table? Your chips are counted in the results.', 'Leave', () => { if (dispatch('leave', { pid: me })) { ui.watch = false; showJoin(); } }); }
    if (m === 'exitlocal') { closeModal(); return confirmBox('Close this table? The chip counts will be wiped.', 'Close table', () => { store.del('ct-local'); location.href = location.pathname; }); }
  });
};
function confirmBox(text, yes, fn) {
  modal(`<p style="font-size:18px;margin:6px 0 16px">${text}</p><div class="cols2"><button class="btn" data-close>Cancel</button><button class="btn gold" id="cfYes">${esc(yes)}</button></div>`);
  $('#cfYes').onclick = () => { closeModal(); fn(); };
}

function openLog() {
  modal(`${head('Hand history')}<ul class="loglist">${(S.log || []).map(l => `<li><time>${new Date(l.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>${esc(l.m)}</li>`).join('')}</ul>`);
}

function openLedger(final) {
  const rows = E.ledger(S), cash = S.cfg.cash, per = S.cfg.start;
  const money = v => cash ? (v < 0 ? '-' : '') + '$' + (Math.abs(v) * cash / per).toFixed(2).replace(/\.00$/, '') : fmt(v);
  const settle = E.settleUp(rows);
  const sum = [`${S.cfg.name} results`, ...rows.map(r => `${r.name}: ${r.net >= 0 ? '+' : ''}${money(r.net)}`), ...(settle.length ? ['', 'Settle up:', ...settle.map(t => `${t.from} pays ${t.to} ${money(t.amt)}`)] : [])].join('\n');
  modal(`${head(final || S.status === 'closed' ? 'Final results' : 'Chip counts')}
    <table class="led"><thead><tr><th>Player</th><th>Bought in</th><th>Now</th><th>+/−</th></tr></thead><tbody>
    ${rows.map(r => `<tr><td>${esc(r.av)} ${esc(r.name)}${r.here ? '' : ' <small class="mute">left</small>'}</td><td>${fmt(r.buyin)}</td><td>${fmt(r.now)}</td><td class="${r.net > 0 ? 'pos' : r.net < 0 ? 'neg' : ''}">${r.net > 0 ? '+' : ''}${money(r.net)}</td></tr>`).join('')}
    </tbody></table>
    ${settle.length ? `<h3>Settle up${cash ? '' : ' (in chips)'}</h3><ul class="loglist">${settle.map(t => `<li><b>${esc(t.from)}</b> pays <b>${esc(t.to)}</b> ${money(t.amt)}</li>`).join('')}</ul>` : ''}
    ${!cash ? '<p class="mute" style="font-size:13px">Tip: the host can set money per buy-in to see this in dollars.</p>' : ''}
    <div class="cols2"><button class="btn" id="copySum">Copy for the group chat</button>${S.status === 'closed' ? '<button class="btn gold" id="newG">Start a new game</button>' : isHost() ? '<button class="btn red" id="endG">End the game</button>' : '<button class="btn" data-close>Close</button>'}</div>`);
  $('#copySum').onclick = async () => { try { await navigator.clipboard.writeText(sum); toast('Copied'); } catch { toast('Copy failed: long-press to select'); } };
  const ng = $('#newG'); if (ng) ng.onclick = () => { closeModal(); showSetup(); };
  const eg = $('#endG'); if (eg) eg.onclick = () => { closeModal(); confirmBox('End the game for everyone? Results stay up and the next person to scan can start a new game.', 'End game', () => dispatch('end')); };
}

function openHost() {
  const c = S.cfg, active = E.handActive(S);
  modal(`${head('Host controls')}
    <h3>Table</h3>
    <label>Table name<input id="hcName" maxlength="24" value="${esc(c.name)}"></label>
    <div class="row2"><label>Small blind<input id="hcSb" type="number" inputmode="numeric" value="${c.sb}"></label><label>Big blind<input id="hcBb" type="number" inputmode="numeric" value="${c.bb}"></label></div>
    <div class="row2"><label>Buy-in chips<input id="hcStart" type="number" inputmode="numeric" value="${c.start}"></label><label>Money per buy-in<input id="hcCash" type="number" inputmode="decimal" value="${c.cash || ''}" placeholder="optional"></label></div>
    <div class="row2"><label>Blinds up every (min, 0 = never)<input id="hcLvl" type="number" inputmode="numeric" value="${c.levelMins}"></label><label>Seats<input id="hcSeats" type="number" inputmode="numeric" min="2" max="10" value="${c.seats}"></label></div>
    <label class="switch"><input type="checkbox" id="hcRb" ${c.rebuys ? 'checked' : ''}><span>Allow rebuys</span></label>
    <button class="btn gold" id="hcSave" style="width:100%;margin-top:8px">Save settings</button>
    ${c.levelMins ? `<button class="btn" id="hcPause" style="width:100%;margin-top:8px">${S.paused ? 'Resume blind clock' : 'Pause blind clock'}</button>` : ''}
    <h3>Players</h3>
    ${E.seated(S).map(p => `<div class="prow"><span class="e">${esc(p.av)}</span><div><b>${esc(p.name)}</b>${p.id === S.host ? ' <small class="mute">host</small>' : ''}<br><small class="mute">${fmt(p.stack)} chips · bought in ${fmt(p.buyin)}${!ui.local && !isGuest(p.id) && !isOnline(p.id) ? ' · offline' : ''}</small></div><span></span>
      <div class="ctl"><input type="number" inputmode="numeric" placeholder="chips" id="hp-${esc(p.id)}" aria-label="Chips for ${esc(p.name)}"><button data-h="set" data-id="${esc(p.id)}">Set chips</button><button data-h="rebuy" data-id="${esc(p.id)}">+ Buy-in</button><button data-h="dealer" data-id="${esc(p.id)}">Deals next</button>${p.id !== me && !ui.local ? `<button data-h="host" data-id="${esc(p.id)}">Make host</button>` : ''}<button data-h="out" data-id="${esc(p.id)}">${p.out ? 'Sit in' : 'Sit out'}</button><button data-h="kick" data-id="${esc(p.id)}">Remove</button></div></div>`).join('')}
    <div class="row2" style="margin-top:10px;align-items:end"><label>Add a player without a phone<input id="hcGuest" maxlength="14" placeholder="Name"></label><button class="btn" id="hcAdd">Add</button></div>
    <h3>Hand</h3>
    <div class="cols2"><button class="btn" id="hcUndo" ${S.undo ? '' : 'disabled'}>Undo last</button><button class="btn" id="hcCancel" ${active ? '' : 'disabled'}>Cancel hand</button></div>
    <button class="btn red" id="hcEnd" style="width:100%;margin-top:8px">End the game</button>`, e => {
    const b = e.target.closest('[data-h]'); if (!b) return;
    const id = b.dataset.id, h = b.dataset.h, p = E.byId(S, id);
    const v = +($('#hp-' + CSS.escape(id))?.value || 0);
    if (h === 'set') { if (!$('#hp-' + CSS.escape(id)).value) return toast('Type the chips first'); dispatch('adjust', { pid: id, stack: v }); }
    if (h === 'rebuy') dispatch('rebuy', { pid: id, amt: v || S.cfg.start });
    if (h === 'dealer') dispatch('dealer', { pid: id });
    if (h === 'host') { dispatch('host', { pid: id }); closeModal(); return; }
    if (h === 'out') dispatch('sitout', { pid: id, out: !p.out });
    if (h === 'kick') return confirmBox(`Remove ${esc(p.name)}? Their chips count in the results.`, 'Remove', () => dispatch('leave', { pid: id }));
    openHost();
  });
  $('#hcSave').onclick = () => {
    const cfg = { name: $('#hcName').value.trim() || c.name, sb: +$('#hcSb').value | 0, bb: +$('#hcBb').value | 0, start: +$('#hcStart').value | 0, cash: Math.max(0, +$('#hcCash').value || 0), levelMins: Math.max(0, +$('#hcLvl').value | 0), seats: +$('#hcSeats').value | 0, rebuys: $('#hcRb').checked };
    if (dispatch('cfg', { cfg })) { toast('Saved'); if (room) rememberTable(room, cfg.name); closeModal(); }
  };
  const pz = $('#hcPause'); if (pz) pz.onclick = () => { dispatch('pause', { on: !S.paused }); openHost(); };
  $('#hcAdd').onclick = () => {
    const n = $('#hcGuest').value.trim(); if (!n) return;
    const used = new Set(E.seated(S).map(p => p.seat)); let seat = 0; while (used.has(seat)) seat++;
    const avs = new Set(E.seated(S).map(p => p.av));
    if (dispatch('sit', { pid: 'g_' + rid(8), name: n, av: E.AVATARS.find(a => !avs.has(a)) || '🙂', seat })) openHost();
  };
  $('#hcUndo').onclick = () => { closeModal(); confirmBox(`Undo ${esc(S.undo.label)}?`, 'Undo', () => dispatch('undo')); };
  $('#hcCancel').onclick = () => { closeModal(); confirmBox('Cancel this hand and give everyone their chips back?', 'Cancel hand', () => dispatch('cancel')); };
  $('#hcEnd').onclick = () => { closeModal(); confirmBox('End the game for everyone? You’ll see the final results and who owes whom.', 'End game', () => dispatch('end')); };
}

/* =====================================================================
   BOOT
   ===================================================================== */
let bootWaiting = false, bootTimer = null;
function bootDecide() {
  if (!bootWaiting) return;
  bootWaiting = false; clearTimeout(bootTimer);
  decide();
}
function decide() {
  if (!S || S.status !== 'live' || Date.now() - (S.ts || 0) > STALE_MS) {
    if (S && S.status === 'closed' && Date.now() - (S.endedAt || 0) < 2 * 3600e3) { show('game'); openLedger(true); return; }
    return showSetup();
  }
  if (mine()) return enterGame();
  if (isHost()) return enterGame();
  showJoin();
}
function startOnline() {
  show('connecting');
  $('#connMsg').textContent = 'Finding your table…';
  const cached = store.get('ct-t-' + room);
  net = makeNet(room);
  bootWaiting = true;
  const t0 = Date.now();
  const check = () => {
    if (!bootWaiting) return;
    if (net.gotState) return; // onRemoteState will decide
    if (net.connected && Date.now() - t0 > 600) {
      // connected, give retained messages a moment to arrive
      clearTimeout(bootTimer);
      bootTimer = setTimeout(() => {
        if (!bootWaiting) return;
        if (cached && !S && Date.now() - (cached.ts || 0) < STALE_MS) { S = cached; net.pub(net.topics.s, S, true); }
        bootDecide();
      }, 1800);
      return;
    }
    if (Date.now() - t0 > 12000) {
      $('#connMsg').textContent = 'Can’t reach the chip servers. Check your internet connection.';
      $('#connRetry').classList.remove('hide');
      if (cached && Date.now() - (cached.ts || 0) < STALE_MS) { S = cached; }
      return;
    }
    setTimeout(check, 200);
  };
  check();
}
$('#connRetry').onclick = () => location.reload();

function startLocal() {
  ui.local = true; room = '';
  document.body.classList.add('local');
  S = store.get('ct-local');
  if (S && S.status === 'live') { enterGame(); return; }
  S = null; showSetup();
}

// boot
if (room) { rememberTable(room, store.get('ct-tables', []).find(t => t.code === room)?.name || ''); startOnline(); }
else if (qs.get('local')) startLocal();
else { renderLanding(); show('landing'); }

window.addEventListener('beforeunload', () => { try { net && net.stop(); } catch {} });
// expose for debugging/tests
window.__ct = { get S() { return S; }, dispatch, ui, me };
