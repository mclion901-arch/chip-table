import * as E from './engine.js';
import * as C from './cards.js';
import * as X from './secure.js';

/* =====================================================================
   Chip Table: everything runs in the browser, no accounts, no server of our own.

   Sync: public MQTT relays over secure WebSockets.
   Security:
   - The table secret lives only in the QR code / link. From it each phone derives
     a private channel name and an AES-GCM key, so the relays (and anyone
     listening on them) see only scrambled data.
   - Every phone has its own signing key; its player id is a hash of that key.
     Each change to the table travels with the signed action that caused it, and
     every phone re-runs the rules on it before accepting it.
   - Virtual cards use mental poker (see cards.js): no phone, the host's
     included, ever knows another player's hole cards.
   ===================================================================== */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString();
const rid = (n = 8, abc = 'abcdefghijkmnpqrstuvwxyz23456789') => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => abc[b % abc.length]).join('');
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const STALE_MS = 10 * 3600e3;

const qs = new URLSearchParams(location.search);
let room = X.clean(qs.get('t')).slice(0, 24);
const BROKERS = (qs.get('broker') || 'wss://broker.emqx.io:8084/mqtt,wss://broker.hivemq.com:8884/mqtt,wss://test.mosquitto.org:8081/mqtt')
  .split(',').filter(u => /^wss?:\/\//.test(u)).slice(0, 4);

let me = null, ident = null, rk = null;
let prof = store.get('ct-prof', { name: '', av: '' });
if (!E.AVATARS.includes(prof.av)) prof.av = '';
const ui = { add: 0, actFor: null, sel: [], watch: false, sound: store.get('ct-sound', true), screen: '', pick: null, foldArm: 0, local: false, addingLocal: false, peek: store.get('ct-peek', true), localPeek: null };
let S = null, Senv = null;   // the table as this phone knows it, and the signed action that produced it
let net = null;
const online = new Map();    // pid -> Map(connection -> info)
const pending = new Set();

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
const isGuest = E.isGuest;
const isOnline = id => ui.local || id === me || (online.get(id)?.size > 0);
const virtual = () => S && S.cfg.mode === 'virtual';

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
  tick() { this.tone([1400], 0.05, 'square', 0.05); },
  card() { this.tone([2200], 0.03, 'triangle', 0.08); },
  nudge() { this.tone([988, 988, 988], 0.08, 'square', 0.06, 0.12); },
};
document.addEventListener('pointerdown', () => audio(), { once: true });

let wake = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wake && document.visibilityState === 'visible') { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ui.screen === 'game') { keepAwake(); drive(); } });

/* ---------------- chips, player tokens, cards ---------------- */
const COLORS = { 1: ['#e2e8f0', '#0f172a'], 5: ['#dc2626', '#fff'], 25: ['#16a34a', '#fff'], 100: ['#1f2937', '#fff'], 500: ['#7c3aed', '#fff'], 1000: ['#eab308', '#1a1300'], 5000: ['#ea580c', '#fff'], 25000: ['#2563eb', '#fff'], 100000: ['#db2777', '#fff'] };
const TOKEN = { red: ['#fb7185', '#be123c'], blue: ['#60a5fa', '#1d4ed8'], green: ['#4ade80', '#15803d'], black: ['#64748b', '#1e293b'], purple: ['#c084fc', '#7e22ce'], orange: ['#fdba74', '#ea580c'], pink: ['#f9a8d4', '#db2777'], teal: ['#5eead4', '#0f766e'], ivory: ['#f1f5f9', '#94a3b8'], yellow: ['#fde047', '#ca8a04'] };
const chipLabel = d => d >= 1000 ? (d / 1000) + 'K' : String(d);
function chipFace(fill, ink, label, fs, cls = '') {
  return `<svg ${cls ? `class="${cls}" ` : ''}viewBox="0 0 100 100"><circle cx="50" cy="50" r="50" fill="${fill}"/><circle cx="50" cy="50" r="43" fill="none" stroke="#fff" stroke-width="9" stroke-dasharray="11.25 22.5" opacity=".95"/><circle cx="50" cy="50" r="33" fill="${fill}"/><circle cx="50" cy="50" r="33" fill="none" stroke="rgba(255,255,255,.45)" stroke-width="1.5"/><circle cx="50" cy="50" r="50" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="2"/><text x="50" y="${50 + fs * 0.35}" text-anchor="middle" font-family="Figtree,sans-serif" font-weight="700" font-size="${fs}" fill="${ink}" letter-spacing="-1">${label}</text></svg>`;
}
function chipSVG(d) { const [c, t] = COLORS[d] || ['#888', '#fff']; const lab = chipLabel(d); return chipFace(c, t, lab, lab.length > 3 ? 24 : lab.length > 2 ? 27 : 32); }
const initials = name => { const w = String(name || '?').trim().split(/\s+/); return esc(((w[0] || '?')[0] + (w[1] ? w[1][0] : '')).toUpperCase()); };
let gid = 0;
function tokenSVG(av, name) {
  const [a, b] = TOKEN[av] || TOKEN.red; const i = initials(name); const id = 'g' + (++gid);
  const ink = av === 'ivory' || av === 'yellow' ? '#0b0f17' : '#fff';
  return `<svg class="tok" viewBox="0 0 100 100"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><circle cx="50" cy="50" r="50" fill="url(#${id})"/><circle cx="50" cy="50" r="49" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="2"/><text x="50" y="${i.length > 1 ? 61 : 63}" text-anchor="middle" font-family="Figtree,sans-serif" font-weight="700" font-size="${i.length > 1 ? 34 : 40}" fill="${ink}" letter-spacing="-1">${i}</text></svg>`;
}
function pileHTML(n, maxStacks = 4) {
  if (!n) return '';
  return E.breakdown(n).slice(0, maxStacks).map(([d, k]) => `<div class="stack">${`<i class="disc" style="--c:${(COLORS[d] || COLORS[1])[0]}"></i>`.repeat(Math.min(k, 9))}</div>`).join('');
}
function chipsFor(n, max = 8) { const out = []; for (const [d, k] of E.breakdown(n)) for (let i = 0; i < k && out.length < max; i++) out.push(d); return out.length ? out : [1]; }
function cardHTML(c, extra = '') {
  if (c == null || c < 0) return `<span class="card back ${extra}"></span>`;
  return `<span class="card ${C.isRed(c) ? 'r' : ''} ${extra}">${C.RANKS[C.rankOf(c)]}<i>${C.SUITS[C.suitOf(c)]}</i></span>`;
}

/* =====================================================================
   NETWORK: encrypted channel, signed actions
   ===================================================================== */
function makeNet() {
  const base = `ct2/${rk.topic}`;
  const topics = { s: base + '/s', p: base + '/p/', fx: base + '/fx' };
  const conns = [];
  const lastHeal = new Map();
  const api = {
    topics, conns, gotState: false,
    get connected() { return conns.some(c => c.connected); },
    async pub(topic, obj, retain = false, only = null) {
      const payload = obj == null ? '' : await X.seal(rk.key, obj);
      for (const c of conns) if (c.connected && (!only || only === c)) c.publish(topic, payload, { qos: 1, retain });
    },
    pubState(only = null) { if (S && Senv) api.pub(topics.s, { st: S, env: Senv }, true, only); },
    presence() { api.pub(topics.p + me, { pid: me, n: prof.name, t: Date.now() }, true); },
    heal(c) {
      if (!S || !Senv || Date.now() - (S.ts || 0) > STALE_MS) return;
      const t = lastHeal.get(c) || 0; if (Date.now() - t < 800) return;
      lastHeal.set(c, Date.now()); api.pubState(c);
    },
    stop() { conns.forEach(c => { try { c.publish(topics.p + me, '', { qos: 0, retain: true }); c.end(true); } catch {} }); },
  };
  if (!window.mqtt) { setTimeout(onNetStatus, 0); return api; }
  for (const url of BROKERS) {
    let c;
    try {
      c = mqtt.connect(url, { clientId: 'ct_' + rid(12), keepalive: 20, reconnectPeriod: 2500, connectTimeout: 9000, clean: true, will: { topic: topics.p + me, payload: '', qos: 0, retain: true } });
    } catch { continue; }
    c.on('connect', () => {
      c._got = false;
      c.subscribe([topics.s, topics.p + '+', topics.fx], { qos: 1 });
      if (mine() || isHost()) api.presence();
      setTimeout(() => { if (c.connected && !c._got && S) api.heal(c); }, 2500);
      onNetStatus();
    });
    c.on('message', async (topic, buf) => {
      const txt = buf && buf.length ? new TextDecoder().decode(buf) : '';
      if (topic.startsWith(topics.p)) {
        const id = topic.slice(topics.p.length);
        if (!online.has(id)) online.set(id, new Map());
        if (!txt) online.get(id).delete(c);
        else { try { const d = await X.open(rk.key, txt); if (d && d.pid === id) online.get(id).set(c, d); } catch { return; } }
        scheduleRender(); return;
      }
      if (topic === topics.s) {
        c._got = true;
        if (!txt) { if (S) api.heal(c); return; }
        let m; try { m = await X.open(rk.key, txt); } catch { if (S) api.heal(c); return; } // not from someone with the table key: put the real table back
        onRemoteState(m, c);
        return;
      }
      if (topic === topics.fx && txt) { try { onFx(await X.open(rk.key, txt)); } catch {} }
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
function onNetStatus() { $('#netBadge').classList.toggle('hide', !!(net && net.connected) || ui.local || ui.screen !== 'game'); }

/** Is this envelope really from the phone it claims, and is its time believable? */
async function verifyEnv(env) {
  if (!env || !env.a || !env.pub || typeof env.sig !== 'string') return false;
  if (typeof env.a.ts !== 'number' || env.a.ts > Date.now() + 20000) return false;
  if ((await X.keyId(env.pub)) !== env.a.by) return false;
  return X.verify(env.pub, env.a, env.sig);
}
const remoteQueue = [];
let remoteBusy = false;
function onRemoteState(m, conn) { remoteQueue.push([m, conn]); if (!remoteBusy) pumpRemote(); }
async function pumpRemote() {
  remoteBusy = true;
  while (remoteQueue.length) { const [m, c] = remoteQueue.shift(); try { await handleRemote(m, c); } catch (e) { console.warn(e); } }
  remoteBusy = false;
}
async function handleRemote(m, conn) {
  const ns = m && m.st, env = m && m.env;
  if (!ns || typeof ns !== 'object' || !Array.isArray(ns.players) || !env) return;
  if (S && !E.newer(ns, S)) {
    if (E.newer(S, ns)) net.heal(conn);
    if (bootWaiting) bootDecide();
    return;
  }
  if (!(await verifyEnv(env))) { console.warn('rejected: bad signature'); if (S) net.heal(conn); return; }
  if (env.a.id !== (ns.acts || [])[0]) return;
  // replay the action ourselves when we can: the state must be exactly what the rules produce
  const base = hist.get(ns.rev - 1);
  if (base && (env.a.type === 'setup' || (base.gid === ns.gid && (base.acts || [])[0] === (ns.acts || [])[1]))) {
    const r = E.apply(base, env.a);
    if (typeof r === 'string' || X.canon(r) !== X.canon(ns)) { warnTamper(env.a.by, ns, conn); return; }
  } else if (S && S.gid === ns.gid) {
    // we missed some updates: only accept them from someone who is part of this table
    if (!(E.byId(S, env.a.by) || S.host === env.a.by || E.byId(ns, env.a.by))) return;
  }
  const old = S; let cur = ns, curEnv = env, republish = false;
  for (const a of [...pending]) {
    if ((cur.acts || []).includes(a.id)) { pending.delete(a); continue; }
    if (cur.rev >= a.rev || Date.now() - a.ts > 15000) {
      pending.delete(a);
      if (a.type === 'setup' || a.type === 'undo' || a.type === 'timeout' || Date.now() - a.ts > 15000 || (a.tries || 0) >= 3) {
        if (a.type === 'setup' && cur.gid !== a.id) toast('Someone else set the table up first. Take a seat!', 3500);
        continue;
      }
      const b = { ...a, ts: Math.max(Date.now(), cur.ts + 1) }; delete b.rev; delete b.tries;
      const r = E.apply(cur, b);
      if (typeof r === 'string') { if (!['shuffle', 'unlock', 'prekey', 'show'].includes(a.type)) toast('That didn’t go through: someone else moved first'); }
      else { cur = r; curEnv = await signEnv(b); b.rev = r.rev; b.tries = (a.tries || 0) + 1; pending.add(b); republish = true; }
    }
  }
  setState(cur, old, curEnv);
  if (republish) net.pubState();
  if (bootWaiting) bootDecide();
}
let lastTamper = 0;
function warnTamper(by, ns, conn) {
  if (S) net.heal(conn);
  if (Date.now() - lastTamper < 10000) return; lastTamper = Date.now();
  const who = (S && E.byId(S, by)?.name) || 'a phone';
  toast(`Ignored an update from ${who} that broke the rules`, 4000);
  console.warn('tampered update rejected', by, ns.rev);
}
async function signEnv(a) { const c = { ...a }; delete c.rev; delete c.tries; return { a: c, pub: ident.pub, sig: await X.sign(ident.priv, c) }; }

const hist = new Map(); // rev -> recent table states, to check what other phones send
function setState(n, o, env) {
  S = n; if (env) Senv = env;
  hist.set(n.rev, n); if (hist.size > 30) hist.delete(Math.min(...hist.keys()));
  if (ui.local) store.set('ct-local', S); else if (room) store.set('ct-t-' + room, { st: S, env: Senv });
  routeAfterState(o);
  render(o, S);
  drive();
}
async function dispatch(type, data = {}, quiet = false) {
  if (!me) return false;
  // on one passed-around phone, this phone does the card work for every player at the table
  const { as, ...rest } = data;
  const by = ui.local && as ? as : me;
  const a = { id: rid(10), type, by, ts: Math.max(Date.now(), (S?.ts || 0) + 1), ...rest };
  let r = E.apply(S, a);
  if (typeof r === 'string') { if (!quiet && r !== 'stale') { toast(r); buzz(60); } return false; }
  const env = ui.local ? null : await signEnv(a);
  // the table may have moved on while we were signing
  if (S && S.rev !== r.rev - 1) { r = E.apply(S, a); if (typeof r === 'string') { if (!quiet && r !== 'stale') toast(r); return false; } }
  a.rev = r.rev;
  if (!ui.local) pending.add(a);
  setState(r, S, env);
  if (!ui.local && net) net.pubState();
  return true;
}
function onFx(m) {
  if (!m || typeof m !== 'object') return;
  if (m.k === 'nudge' && m.to === me && ui.screen === 'game') { snd.nudge(); buzz([80, 60, 80, 60, 80]); toast(`${String(m.from || 'Someone').slice(0, 14)} says: your turn!`); }
}
let renderQueued = false;
function scheduleRender() { if (renderQueued) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; if (S) render(null, S); }); }
addEventListener('resize', scheduleRender);

function routeAfterState(o) {
  if (!S) return;
  if (ui.screen === 'game') {
    if (S.status === 'closed' && o && o.status !== 'closed') openLedger(true);
    if (!ui.local && !ui.watch && !E.byId(S, me) && !isHost() && S.status === 'live' && o && (E.byId(o, me) || o.gid !== S.gid)) {
      toast(o.gid !== S.gid ? 'A new game started: take a seat' : 'You’re no longer at the table', 3500); showJoin();
    }
  }
  if (ui.screen === 'join') renderJoin();
}

/* =====================================================================
   VIRTUAL CARDS: each phone does its part of the shuffle and deal automatically
   ===================================================================== */
const hk = store.get('ct-hk', {}); // `${gid}:${hand}:${pid}` -> {e, d}: this hand's keys, kept if the page reloads
function handKey(pid) {
  const k = `${S.gid}:${S.hand}:${pid}`;
  if (!hk[k]) {
    let e; do e = X.randBig(32) | 1n; while (e >= C.Q);
    hk[k] = { e: C.toHex(e), d: C.toHex(C.modinv(e, C.Q)) };
    const keys = Object.keys(hk); if (keys.length > 40) keys.slice(0, keys.length - 40).forEach(x => delete hk[x]);
    store.set('ct-hk', hk);
  }
  return { e: C.fromHex(hk[k].e), d: C.fromHex(hk[k].d) };
}
const tick = () => new Promise(r => setTimeout(r, 0));
async function powAll(vals, exp) { const out = []; for (let i = 0; i < vals.length; i++) { out.push(C.toHex(C.modpow(C.fromHex(vals[i]), exp))); if (i % 6 === 5) await tick(); } return out; }
const myParts = () => S && S.v ? S.v.parts.filter(pid => pid === me || (ui.local && isGuest(pid))) : [];
let driving = false, driveAgain = false;
const prekeyed = new Set();
async function drive() {
  if (driving) { driveAgain = true; return; }
  if (!S || !S.v || !virtual() || S.status !== 'live') return;
  driving = true;
  try {
    do {
      driveAgain = false;
      const v = S.v; if (!v) break;
      const hand = S.hand, gid = S.gid, stage = v.stage, step = v.step;
      const actor = v.parts[v.step];
      if (stage === 'shuffle' && myParts().includes(actor)) {
        const { e } = handKey(actor);
        const input = v.step === 0 ? C.DECK : v.deck;
        const out = await powAll(input, e);
        for (let i = out.length - 1; i > 0; i--) { const j = X.randInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
        if (S.hand === hand && S.gid === gid && S.v && S.v.stage === stage && S.v.step === step) await dispatch('shuffle', { deck: out, as: actor }, true);
        continue;
      }
      if (['holes', 'flop', 'turn', 'river'].includes(stage) && myParts().includes(actor)) {
        const { d } = handKey(actor);
        const need = E.needs(S, actor);
        const outs = await powAll(need.map(k => v.cur[k]), d);
        const vals = {}; need.forEach((k, i) => { vals[k] = outs[i]; });
        if (S.v && S.v.stage === stage && S.v.step === step) await dispatch('unlock', { vals, base: E.baseOf(S.v, need), as: actor }, true);
        continue;
      }
      // folded: unlock the rest of the board ahead of time so the hand doesn't need this phone
      for (const pid of myParts()) {
        const p = E.byId(S, pid);
        if (p && p.folded && S.v && S.v.deck) {
          const fut = E.futurePositions(S, pid);
          const key = `${gid}:${hand}:${pid}:${fut.join(',')}`;
          if (fut.length && !prekeyed.has(key)) {
            prekeyed.add(key);
            const { d } = handKey(pid);
            const outs = await powAll(fut.map(k => S.v.cur[k]), d);
            const vals = {}; fut.forEach((k, i) => { vals[k] = outs[i]; });
            if (S.v) await dispatch('prekey', { vals, base: E.baseOf(S.v, fut), as: pid }, true);
          }
        }
      }
      if (S.v && S.v.stage === 'show') {
        for (const pid of myParts()) {
          const p = E.byId(S, pid);
          if (p && E.live(p) && S.v && !S.v.shown[pid]) await dispatch('show', { d: C.toHex(handKey(pid).d), as: pid }, true);
        }
      }
    } while (driveAgain);
  } finally { driving = false; }
}
setInterval(() => { if (S && S.v) drive(); }, 2000);
/** The two hole cards of a player: our own (we hold the key) or anyone's once shown. */
const holeCache = new Map();
function holeCards(pid, st = S) {
  const v = st.v && st.v.holes && Object.keys(st.v.holes).length ? st.v : (st.street === 'idle' ? st.vlast : null);
  if (!v || !v.parts.includes(pid)) return null;
  if (v.shown && v.shown[pid]) return v.shown[pid];
  if (pid !== me && !(ui.local && isGuest(pid))) return null;
  const ck = `${st.gid}:${st.hand}:${pid}`;
  if (holeCache.has(ck)) return holeCache.get(ck);
  const keyRec = hk[ck]; if (!keyRec || !v.holes) return null;
  const L = C.layout(v.parts.length);
  const ks = L.holes.filter(k => C.holeOwner(v.parts, k) === pid);
  if (ks.some(k => !v.holes[k])) return null;
  const cards = ks.map(k => C.decodeCard(C.toHex(C.modpow(C.fromHex(v.holes[k]), C.fromHex(keyRec.d)))));
  if (cards.some(c => c < 0)) return null;
  holeCache.set(ck, cards);
  return cards;
}
const boardOf = st => (st.v ? st.v.board : st.street === 'idle' && st.vlast ? st.vlast.board : []) || [];

/* =====================================================================
   LANDING
   ===================================================================== */
function renderLanding() {
  const stacks = [[1000, 6], [100, 9], [25, 7], [5, 11], [100, 5]];
  $('#heroArt').innerHTML = `<div class="stacks">${stacks.map(([d, k]) => `<div class="stack" style="transform:scale(2.2);margin:0 14px">${`<i class="disc" style="--c:${COLORS[d][0]}"></i>`.repeat(k)}</div>`).join('')}</div>`;
  const mt = store.get('ct-tables', []).filter(t => t.code && t.code.length >= 16);
  $('#myTables').innerHTML = mt.length ? '<h3>Your tables</h3>' + mt.slice(0, 4).map(t => `<div class="tbl"><span><b class="num">${esc(t.name || 'Table')}</b><span class="mute">${esc(X.pretty(t.code).slice(0, 4))}</span></span><span><button class="btn ghost" data-qr="${esc(t.code)}">QR</button> <a class="btn" href="?t=${encodeURIComponent(t.code)}">Open</a></span></div>`).join('') : '';
}
$('#myTables').addEventListener('click', e => { const b = e.target.closest('[data-qr]'); if (b) openInvite(b.dataset.qr, true); });
$('#newTableBtn').onclick = () => { const code = X.newSecret(); rememberTable(code, ''); openInvite(code, true); };
function rememberTable(code, name) {
  const mt = store.get('ct-tables', []).filter(t => t.code !== code);
  mt.unshift({ code, name }); store.set('ct-tables', mt.slice(0, 8));
}
$('#codeGo').onclick = () => {
  const c = X.clean($('#codeIn').value);
  if (c.length !== 16) return toast('Table codes are 16 letters and numbers, as shown under the QR code');
  location.href = '?t=' + c;
};
$('#codeIn').addEventListener('keydown', e => { if (e.key === 'Enter') $('#codeGo').click(); });
$('#localBtn').onclick = () => startLocal();

/* =====================================================================
   PROFILE (name + chip colour)
   ===================================================================== */
function profileHTML(prefix) {
  const taken = new Set(S ? E.seated(S).filter(p => p.id !== me || ui.addingLocal).map(p => p.av) : []);
  if (!prof.av || taken.has(prof.av)) prof.av = E.AVATARS.find(a => !taken.has(a)) || E.AVATARS[0];
  const other = ui.addingLocal && prefix === 'j';
  return `<label>${other ? 'Next player’s name' : 'Your name'}<input id="${prefix}Nm" maxlength="14" autocomplete="${other ? 'off' : 'nickname'}" placeholder="${other ? 'e.g. Ana' : 'What friends call you'}" value="${esc(prof.name)}"></label>
  <h3>${other ? 'Their colour' : 'Your colour'}</h3><div class="tokens" id="${prefix}Av">${E.AVATARS.map(a => `<button type="button" data-av="${a}" class="${a === prof.av ? 'on' : ''} ${taken.has(a) ? 'taken' : ''}" ${taken.has(a) ? 'disabled' : ''} aria-label="${a}">${tokenSVG(a, prof.name || '?')}</button>`).join('')}</div>`;
}
function bindProfile(prefix, onChange) {
  const nm = $('#' + prefix + 'Nm');
  const repaint = () => $$('#' + prefix + 'Av button').forEach(b => { b.innerHTML = tokenSVG(b.dataset.av, prof.name || '?'); });
  nm.oninput = () => { prof.name = nm.value.trim().slice(0, 14); if (!ui.addingLocal) store.set('ct-prof', prof); repaint(); onChange && onChange(); };
  $('#' + prefix + 'Av').onclick = e => {
    const b = e.target.closest('[data-av]'); if (!b || b.disabled) return;
    prof.av = b.dataset.av; if (!ui.addingLocal) store.set('ct-prof', prof);
    $$('#' + prefix + 'Av button').forEach(x => x.classList.toggle('on', x === b)); snd.click(); onChange && onChange();
  };
}

/* =====================================================================
   SETUP (host)
   ===================================================================== */
function radioVal(sel) { return $(sel + ' .on')?.dataset.v; }
function setRadio(sel, v) { $$(sel + ' button').forEach(b => b.classList.toggle('on', String(b.dataset.v) === String(v))); }
function showSetup() {
  const prev = S && S.cfg;
  if (prev) {
    $('#sName').value = prev.name; $('#sStart').value = prev.start; $('#sSb').value = prev.sb; $('#sBb').value = prev.bb;
    $('#sRebuys').checked = prev.rebuys; $('#sCash').value = prev.cash || ''; $('#sCheat').checked = prev.cheat !== false;
    setRadio('#sLevel', prev.levelMins); setRadio('#sSeats', Math.min(8, Math.max(3, prev.seats))); setRadio('#sTimer', prev.turnSecs || 0); setRadio('#sMode', prev.mode || 'real');
  }
  updateModeNote();
  syncPresets();
  const stale = S && S.status === 'live';
  $('#resumeBox').classList.toggle('hide', !stale || ui.local);
  if (stale) {
    const ago = Math.round((Date.now() - S.ts) / 3600e3);
    $('#resumeTxt').textContent = `There’s an unfinished game from ${ago >= 24 ? Math.round(ago / 24) + ' day' + (ago >= 48 ? 's' : '') : ago + ' hour' + (ago === 1 ? '' : 's')} ago with ${E.seated(S).length} players. Pick it up, or start fresh below.`;
  }
  $('#setupSub').textContent = ui.local
    ? 'Set the table up, then add everyone’s names. Pass the phone to whoever’s turn it is.'
    : 'You’re first here. Set the table up, then friends scan the same QR code to join.';
  $('#hostProfile').innerHTML = profileHTML('h');
  bindProfile('h');
  show('setup');
}
function updateModeNote() {
  $('#modeNote').textContent = radioVal('#sMode') === 'virtual'
    ? (ui.local ? 'The app shuffles and deals. Each player peeks at their own cards when the phone comes to them.'
      : 'The app shuffles and deals. Each phone sees only its own two cards: not even the host can see anyone else’s.')
    : 'You deal real cards. The app handles chips, blinds and the pot, and you tap who won.';
}
$$('.pills.radio').forEach(g => g.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; g.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); snd.click(); if (g.id === 'sMode') updateModeNote(); }));
$$('.pills[data-for]').forEach(g => g.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; snd.click();
  if (g.dataset.for === 'sStart') $('#sStart').value = b.textContent;
  else { const [a, c] = b.textContent.split('/'); $('#sSb').value = a; $('#sBb').value = c; }
  syncPresets();
}));
/** Highlight the preset that matches what's in the boxes (none if a custom value was typed). */
function syncPresets() {
  $$('.pills[data-for="sStart"] button').forEach(b => b.classList.toggle('on', +b.textContent === +$('#sStart').value));
  $$('.pills[data-for="sBlinds"] button').forEach(b => { const [a, c] = b.textContent.split('/'); b.classList.toggle('on', +a === +$('#sSb').value && +c === +$('#sBb').value); });
}
['#sStart', '#sSb', '#sBb'].forEach(id => $(id).addEventListener('input', syncPresets));
syncPresets();
$('#resumeBtn').onclick = async () => {
  if (mine()) { if (!isHost()) await dispatch('host', { pid: me, claim: true }); enterGame(); }
  else showJoin();
};
$('#setupGo').onclick = async () => {
  const name = prof.name || $('#hNm').value.trim();
  const playing = $('#sPlaying').checked;
  if (playing && !name) { toast('Type your name first'); $('#hNm').focus(); return; }
  const cfg = {
    name: $('#sName').value.trim() || 'Poker night',
    start: +$('#sStart').value || 1000, sb: +$('#sSb').value || 0, bb: +$('#sBb').value || 10,
    levelMins: +radioVal('#sLevel') || 0, seats: +radioVal('#sSeats') || 6, turnSecs: +radioVal('#sTimer') || 0,
    rebuys: $('#sRebuys').checked, cheat: $('#sCheat').checked, cash: +$('#sCash').value || 0, mode: radioVal('#sMode') || 'real',
  };
  if (cfg.sb > cfg.bb) { toast('The small blind can’t be bigger than the big blind'); return; }
  prof.name = name; store.set('ct-prof', prof);
  const ok = await dispatch('setup', playing ? { cfg, name, av: prof.av, seat: 0, local: ui.local } : { cfg, name: name || 'Host', local: ui.local });
  if (!ok) return;
  if (net) net.presence();
  if (room) rememberTable(room, cfg.name);
  if (ui.local) { ui.addingLocal = true; prof = { name: '', av: '' }; showJoin(); return; }
  enterGame();
  setTimeout(() => { if (isHost() && ui.screen === 'game' && $('#modal').classList.contains('hide')) openInvite(room); }, 700);
};

/* =====================================================================
   JOIN
   ===================================================================== */
function showJoin() {
  ui.pick = null;
  const p = mine();
  if (p && !ui.addingLocal) ui.pick = p.seat;
  $('#joinTitle').textContent = ui.addingLocal ? 'Who’s playing?' : p ? 'Your seat' : 'Take a seat';
  $('#joinProfile').innerHTML = profileHTML('j');
  bindProfile('j', () => { updateJoinBtn(); renderJoin(); });
  $('#watchBtn').textContent = ui.addingLocal ? 'Done adding players' : 'Just watch on this screen';
  $('#watchBtn').classList.toggle('hide', !!p && !ui.addingLocal);
  show('join');
  renderJoin();
}
function starterStack(start, b) {
  const d = E.denoms(b.sb, b.bb);
  return [[d[2], .5], [d[1], .3], [d[0], .2]].map(([den, f]) => `<div class="stack">${`<i class="disc" style="--c:${(COLORS[den] || COLORS[1])[0]}"></i>`.repeat(Math.max(1, Math.min(9, Math.round(start * f / den))))}</div>`).join('');
}
function dealCardHTML() {
  const c = S.cfg, b = E.blinds(S);
  const host = E.byId(S, S.host);
  const facts = [
    [`${fmt(b.sb)} / ${fmt(b.bb)}`, 'small and big blind'],
    [c.mode === 'virtual' ? 'App deals' : 'Real deck', c.mode === 'virtual' ? 'virtual cards, only you see yours' : 'someone deals physical cards'],
    [c.levelMins ? `Every ${c.levelMins} min` : 'Fixed', c.levelMins ? 'the blinds go up' : 'the blinds stay the same'],
    [c.turnSecs ? `${c.turnSecs} seconds` : 'No timer', 'to make each move'],
    [c.rebuys ? 'Allowed' : 'Off', c.rebuys ? `rebuy ${fmt(c.start)} if you run out` : 'no rebuys tonight'],
    [`${E.seated(S).length} of ${c.seats}`, 'seats taken'],
  ];
  if (c.cash) facts.push([`$${c.cash}`, 'per buy-in, settled at the end']);
  return `<div class="deal-card">
    <div class="stackart">${starterStack(c.start, b)}</div>
    <div class="big">${fmt(c.start)}<small>chips</small></div>
    <div class="sub">That’s what you sit down with at ${esc(c.name)}${host ? `, hosted by ${esc(host.name)}` : ''}.</div>
    <div class="facts">${facts.map(([v, l]) => `<div><b>${esc(v)}</b>${esc(l)}</div>`).join('')}</div></div>`;
}
function renderJoin() {
  if (!S) return;
  if (ui.addingLocal) {
    const ps = E.seated(S), n = ps.length;
    $('#dealCard').innerHTML = `<p class="lead">Everyone plays on this one phone. Add each person at the table here, then pass the phone to whoever’s turn it is.</p>
      <div class="local-list">${ps.map(p => `<span class="lp"><span class="mtok">${tokenSVG(p.av, p.name)}</span>${esc(p.name)}</span>`).join('')}</div>
      <button class="btn gold big" id="localStart" ${n < 2 ? 'disabled' : ''}>${n < 2 ? 'Add at least one more player' : `Start playing with ${n} players`}</button>`;
    $('#localStart').onclick = () => $('#watchBtn').click();
  } else $('#dealCard').innerHTML = dealCardHTML();
  const N = S.cfg.seats, el = $('#seatPicker');
  let h = '<div class="felt"></div>';
  for (let k = 0; k < N; k++) {
    const p = E.seated(S).find(q => q.seat === k);
    const [x, y] = seatXY(k, N, 0, 0.42, 0.40);
    if (p && !(p.id === me && !ui.addingLocal)) h += `<div class="seat" style="left:${x}%;top:${y}%"><div class="av">${tokenSVG(p.av, p.name)}</div><div class="nm">${esc(p.name)}</div></div>`;
    else h += `<button class="slot pickable ${ui.pick === k ? 'chosen' : ''}" data-k="${k}" style="left:${x}%;top:${y}%" aria-label="Seat ${k + 1}">${ui.pick === k ? tokenSVG(prof.av, prof.name || '?') : '+'}</button>`;
  }
  el.innerHTML = h;
  if (ui.pick != null && E.seated(S).some(q => q.seat === ui.pick && (q.id !== me || ui.addingLocal))) { ui.pick = null; toast('Someone just took that seat'); }
  updateJoinBtn();
}
function updateJoinBtn() {
  const b = $('#joinGo');
  b.disabled = ui.pick == null || !prof.name;
  b.textContent = ui.pick == null ? (ui.addingLocal ? 'Tap a seat for them' : 'Tap an empty seat') : !prof.name ? (ui.addingLocal ? 'Type their name' : 'Type your name') : ui.addingLocal ? `Add ${prof.name}` : mine() ? 'Save' : `Sit down with ${fmt(S ? S.cfg.start : 0)} chips`;
}
$('#seatPicker').addEventListener('click', e => { const b = e.target.closest('[data-k]'); if (!b) return; ui.pick = +b.dataset.k; snd.click(); buzz(10); renderJoin(); });
$('#joinGo').onclick = async () => {
  if (ui.pick == null) return;
  if (ui.addingLocal) {
    const seat = ui.pick; ui.pick = null;   // the seat is about to be filled: don't warn that it was "taken"
    const ok = await dispatch('sit', { pid: 'g_' + rid(8), name: prof.name, av: prof.av, seat });
    if (!ok) ui.pick = seat;
    if (ok) { prof = { name: '', av: '' }; ui.pick = null; showJoin(); setTimeout(() => $('#jNm').focus(), 50); }
    return;
  }
  if (await dispatch('sit', { pid: me, name: prof.name, av: prof.av, seat: ui.pick })) { store.set('ct-prof', prof); net && net.presence(); enterGame(); }
};
$('#watchBtn').onclick = () => {
  if (ui.addingLocal) { ui.addingLocal = false; prof = store.get('ct-prof', prof); enterGame(); return; }
  ui.watch = true; document.body.classList.add('watch'); enterGame();
};

/* =====================================================================
   GAME TABLE
   ===================================================================== */
/** How far from the middle seats and bets sit, so seats stay inside the table area on short screens. */
function radii() {
  const r = $('#tableArea').getBoundingClientRect();
  const W = r.width || 400, H = r.height || 500;
  // a seat reaches about 78px above (or below) its avatar's centre with its name plate
  const ry = Math.max(0.22, Math.min(0.37, 0.5 - ($('#tableArea').classList.contains('crowd') ? 62 : 78) / H));
  const rx = Math.max(0.3, Math.min(0.37, 0.5 - 50 / W));
  return { rx, ry, bx: rx * 0.7, by: ry * 0.52, H: r.height };
}
function seatXY(k, N, myk, rx = 0.37, ry = 0.385) {
  const a = Math.PI / 2 + (k - myk) * 2 * Math.PI / N;
  return [50 + Math.cos(a) * rx * 100, 50 + Math.sin(a) * ry * 100, a];
}
function enterGame() { $('#inviteBtn').classList.toggle('hide', ui.local); show('game'); if (!ui.local) net && net.presence(); }
const seatEls = new Map();
function mySlot() { const p = mine(); return ui.local ? (E.byId(S, S.turn)?.seat ?? E.byId(S, S.host)?.seat ?? 0) : p ? p.seat : 0; }
function anchor(p, kind) {
  const r = $('#tableArea').getBoundingClientRect();
  if (kind === 'pot') { const pr = $('#potPile').getBoundingClientRect(); return { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 || r.top + r.height * 0.5 }; }
  const R = radii();
  const [x, y] = seatXY(p.seat, S.cfg.seats, mySlot(), kind === 'bet' ? R.bx : R.rx, kind === 'bet' ? R.by : R.ry);
  return { x: r.left + r.width * x / 100, y: r.top + r.height * y / 100 };
}

function render(o, n) {
  if (!n || ui.screen !== 'game') return;
  const N = n.cfg.seats, myk = mySlot();
  const active = E.handActive(n);
  $('#handsBtn').classList.toggle('hide', !n.cfg.cheat);
  updateClock();
  $('#tableArea').classList.toggle('crowd', E.seated(n).length >= 7 || (N >= 7 && innerWidth < 400) || $('#tableArea').clientHeight < 300);
  const R = radii();
  const ids = new Set();
  const winners = new Set(n.street === 'idle' && n.last ? n.last.ids : []);
  const selecting = n.street === 'showdown' && !n.v ? (n.pots.find(pt => !pt.won)?.el || []) : [];
  const vstate = n.v || (n.street === 'idle' ? n.vlast : null);
  for (const p of n.players) {
    ids.add(p.id);
    let el = seatEls.get(p.id);
    if (!el) {
      el = document.createElement('div'); el.className = 'seat'; el.dataset.id = p.id;
      el.innerHTML = '<div class="av"><span class="tokwrap"></span><i class="ring"></i><svg class="timer hide" viewBox="0 0 68 68"><circle cx="34" cy="34" r="31"/></svg><b class="dot"></b><span class="tagb empty"></span><div class="hole"></div></div><div class="nm"></div><div class="st"></div><div class="hn"></div>';
      const bet = document.createElement('div'); bet.className = 'bet'; bet.dataset.id = p.id; el._bet = bet;
      $('#seats').append(bet, el); seatEls.set(p.id, el); el._stack = p.stack;
    }
    const [x, y] = seatXY(p.seat, N, myk, R.rx, R.ry);
    el.style.left = x + '%'; el.style.top = y + '%';
    el.classList.toggle('up', y < 45);
    el.classList.toggle('right', x > 58);
    const tk = p.av + '|' + p.name;
    if (el._tk !== tk) { el.querySelector('.tokwrap').innerHTML = tokenSVG(p.av, p.name); el._tk = tk; }
    el.querySelector('.nm').textContent = p.name;
    const tag = el.querySelector('.tagb');
    let t = '', cls = '';
    if (p.gone) t = 'Left';
    else if (active && p.inHand && p.folded) t = 'Folded';
    else if (active && p.allIn) { t = 'All in'; cls = 'allin'; }
    else if (active && !p.inHand) t = p.out ? 'Away' : 'Next hand';
    else if (!active && p.out) t = 'Away';
    else if (!active && p.stack === 0) t = 'Out of chips';
    tag.textContent = t; tag.className = 'tagb ' + (t ? cls : 'empty');
    el.classList.toggle('me', p.id === me && !ui.local);
    el.classList.toggle('turn', n.turn === p.id && !E.dealing(n));
    el.classList.toggle('fold', active && p.inHand && p.folded);
    el.classList.toggle('out', (active && !p.inHand) || (!active && p.out) || p.gone);
    el.classList.toggle('offline', !ui.local && !isOnline(p.id) && !isGuest(p.id));
    el.classList.toggle('guest', isGuest(p.id) || ui.local);
    el.classList.toggle('pick', selecting.includes(p.id));
    el.classList.toggle('sel', selecting.includes(p.id) && ui.sel.includes(p.id));
    if (winners.has(p.id) && o && o.street !== 'idle') { el.classList.remove('winner'); void el.offsetWidth; el.classList.add('winner'); }
    tween(el.querySelector('.st'), el._stack, p.stack); el._stack = p.stack;
    // cards in front of the seat (virtual): face down, or face up once shown
    const hole = el.querySelector('.hole'), hn = el.querySelector('.hn');
    if (vstate && vstate.parts && vstate.parts.includes(p.id) && vstate.holes && Object.keys(vstate.holes).length && !(active && p.folded)) {
      const shown = vstate.shown && vstate.shown[p.id];
      const key = shown ? shown.join(',') : 'back';
      if (hole._k !== key) { hole.innerHTML = shown ? shown.map(c => cardHTML(c, 'sm flip')).join('') : cardHTML(null, 'sm') + cardHTML(null, 'sm'); hole._k = key; }
      hn.textContent = (vstate.names && vstate.names[p.id]) || ''; hn.classList.toggle('win', winners.has(p.id));
    } else { if (hole._k) { hole.innerHTML = ''; hole._k = ''; } hn.textContent = ''; }
    const ghost = (p.id === controlledActor()?.id) && ui.add > 0 && n.turn === p.id;
    const shownBet = ghost ? p.bet + ui.add : p.bet;
    const [bx, by] = seatXY(p.seat, N, myk, R.bx, R.by);
    el._bet.style.left = bx + '%'; el._bet.style.top = by + '%';
    el._bet.classList.toggle('ghost', ghost);
    const blindTag = !ghost && n.street === 'preflop' && !p.acted && (p.id === n.sbId ? 'SB ' : p.id === n.bbId ? 'BB ' : '');
    el._bet.innerHTML = shownBet > 0 ? `<div class="pile">${pileHTML(shownBet, 3)}</div><div class="amt">${blindTag || ''}${fmt(shownBet)}</div>` : '';
  }
  for (const [id, el] of seatEls) if (!ids.has(id)) { el._bet.remove(); el.remove(); seatEls.delete(id); }
  const d = n.players.find(p => p.seat === n.dseat);
  const db = $('#dbtn');
  if (d && n.hand > 0) {
    // in front of the player, a little to one side of their bet
    const a = Math.PI / 2 + (d.seat - myk) * 2 * Math.PI / N + (N > 6 ? 0.34 : 0.42);
    db.style.left = (50 + Math.cos(a) * R.rx * 0.74 * 100) + '%'; db.style.top = (50 + Math.sin(a) * R.ry * 0.7 * 100) + '%';
    db.classList.remove('hide');
  } else db.classList.add('hide');
  // community cards (virtual)
  const board = boardOf(n);
  const bEl = $('#board');
  const isV = n.cfg.mode === 'virtual' && (active || (n.vlast && n.street === 'idle'));
  bEl.classList.toggle('hide', !isV || !board.length);
  // on a short table the street name gives way to the bets; the board or the dealing hint says the same
  $('#stamp').classList.toggle('hide', (isV && board.length > 0) || (active && R.H < 370));
  if (isV) {
    const key = board.join(',');
    if (bEl._k !== key) {
      const prevLen = bEl._k ? bEl._k.split(',').filter(Boolean).length : 0;
      bEl.innerHTML = Array.from({ length: 5 }, (_, i) => i < board.length ? cardHTML(board[i], i >= prevLen ? 'flip' : '') : '<span class="card slot"></span>').join('');
      if (board.length > prevLen && o) snd.card();
      bEl._k = key;
    }
  }
  const collected = E.potCollected(n), total = E.isBetting(n) ? E.potTotal(n) : collected;
  $('#potPile').innerHTML = pileHTML(collected, 5);
  const pa = $('#potAmt'), ptxt = total ? fmt(total) : '';
  if (pa.dataset.v !== ptxt) { pa.dataset.v = ptxt; pa.innerHTML = total ? `<small>Pot</small>${ptxt}` : ''; pa.classList.remove('bump'); void pa.offsetWidth; pa.classList.add('bump'); }
  const dealer = d ? d.name : '';
  const stName = { idle: n.hand ? '' : 'Ready when you are', preflop: 'Pre-flop', flop: 'Flop', turn: 'Turn', river: 'River', showdown: 'Showdown' }[n.street] || '';
  let hint;
  if (n.v) {
    const who = E.byId(n, n.v.parts[n.v.step]);
    hint = {
      shuffle: `Shuffling on ${who ? who.name + '’s' : 'a'} phone…`, holes: 'Dealing…',
      flop: 'Turning over the flop…', turn: 'Turning over the turn…', river: 'Turning over the river…',
      show: 'Showing hands…', stuck: 'This hand is stuck', bet: n.runout ? 'Everyone’s all in' : '',
    }[n.v.stage] || '';
  } else {
    hint = {
      idle: n.hand ? '' : (n.cfg.mode === 'virtual' ? 'The app will deal' : 'Waiting for the first deal'),
      preflop: `${dealer} deals 2 cards each`, flop: `${dealer}: burn 1, turn 3`, turn: `${dealer}: burn 1, turn 1`, river: `${dealer}: burn 1, turn 1`,
      showdown: n.runout ? 'All in: deal the rest, then show' : 'Show your cards',
    }[n.street] || '';
  }
  const stamp = $('#stamp');
  if (stamp.textContent !== stName) { stamp.textContent = stName; stamp.classList.remove('pop'); void stamp.offsetWidth; stamp.classList.add('pop'); }
  $('#hint').textContent = hint;
  renderSheet(o, n);
  // the sheet can change height: place the seats again for the new space
  if ($('#tableArea').getBoundingClientRect().height !== R.H) scheduleRender();
  updateTimers();
  if (o) runFx(o, n);
}

function tween(el, from, to) {
  if (from === to || from == null || reduced()) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), dur = 600;
  const step = t => { const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(Math.round(from + (to - from) * e)); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
function updateClock() {
  if (!S || ui.screen !== 'game') return;
  const b = E.blinds(S);
  const bt = `${fmt(b.sb)}/${fmt(b.bb)}`;
  if ($('#tBlinds').textContent !== bt) $('#tBlinds').textContent = bt;
  // blinds going up: a short countdown beside them
  let clk = '';
  if (S.cfg.levelMins) {
    if (S.paused) clk = 'paused';
    else if (S.levelAt) {
      const left = S.levelAt + S.cfg.levelMins * 60000 - Date.now();
      clk = left <= 0 ? 'up next hand' : `↑ ${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;
    }
  }
  $('#tClock').textContent = clk;
}
setInterval(updateClock, 1000);

/* ---------------- turn timers ---------------- */
let timedOutKey = '', lastTickSec = -1;
function updateTimers() {
  if (!S || ui.screen !== 'game') return;
  const dl = E.deadline(S);
  for (const [id, el] of seatEls) {
    const svg = el.querySelector('svg.timer');
    if (!dl || S.turn !== id) { svg.classList.add('hide'); continue; }
    const total = S.clock && S.clock.pid === id ? (S.clock.until - S.clock.start) : S.cfg.turnSecs * 1000;
    const left = Math.max(0, dl - Date.now());
    const circ = 2 * Math.PI * 31;
    const c = svg.querySelector('circle');
    c.style.strokeDasharray = circ; c.style.strokeDashoffset = circ * (1 - (total ? left / total : 0));
    svg.classList.remove('hide'); svg.classList.toggle('low', left < 6000);
  }
  const t = $('#tmr');
  if (t) {
    if (!dl) t.textContent = '';
    else { const left = Math.max(0, Math.ceil((dl - Date.now()) / 1000)); t.textContent = left + 's'; t.classList.toggle('low', left <= 5); }
  }
  if (!dl) return;
  const left = dl - Date.now();
  const actor = controlledActor();
  if (actor && actor.id === S.turn && left > 0 && left <= 5000) { const sec = Math.ceil(left / 1000); if (sec !== lastTickSec) { lastTickSec = sec; snd.tick(); buzz(30); } }
  if (left <= 0) {
    const key = `${S.gid}:${S.rev}:${S.turn}`;
    if (timedOutKey === key) return;
    // the player's own phone acts first, then the host, then anyone (in case their phone is locked)
    const delay = (S.turn === me || ui.local) ? 0 : isHost() ? 1500 : 3000 + Math.random() * 1500;
    if (-left >= delay) { timedOutKey = key; dispatch('timeout', { pid: S.turn }, true); }
  }
}
setInterval(updateTimers, 250);

/* ---------------- animations ---------------- */
function reduced() { return matchMedia('(prefers-reduced-motion: reduce)').matches; }
function fly(from, to, amount, delay = 0, opts = {}) {
  if (!from || !to || amount <= 0) return;
  chipsFor(amount, opts.max || 6).forEach((d, i) => {
    const el = document.createElement('div'); el.className = 'fchip'; el.innerHTML = chipSVG(d);
    $('#fx').append(el);
    const jx = (Math.random() - 0.5) * 14, jy = (Math.random() - 0.5) * 10;
    const mx = (from.x + to.x) / 2, my = Math.min(from.y, to.y) - 50 - Math.random() * 30;
    const anim = el.animate([
      { transform: `translate(${from.x}px,${from.y}px) scale(.9) rotate(0deg)`, opacity: 0.4 },
      { transform: `translate(${mx}px,${my}px) scale(1.2) rotate(${180 + i * 40}deg)`, opacity: 1, offset: 0.45 },
      { transform: `translate(${to.x + jx}px,${to.y + jy}px) scale(.85) rotate(${360 + i * 60}deg)`, opacity: 1 },
    ], { duration: reduced() ? 1 : 520 + Math.random() * 120, delay: delay + i * 70, easing: 'cubic-bezier(.3,.7,.4,1)', fill: 'both' });
    anim.onfinish = () => { snd.click(0.8); el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' }).onfinish = () => el.remove(); };
  });
}
function floatText(at, txt) {
  if (!at) return;
  const el = document.createElement('div'); el.className = 'plus'; el.textContent = txt;
  el.style.left = at.x + 'px'; el.style.top = at.y + 'px';
  $('#fx').append(el);
  el.animate([{ transform: 'translate(-50%,-30%) scale(.6)', opacity: 0 }, { transform: 'translate(-50%,-90%) scale(1.15)', opacity: 1, offset: .25 }, { transform: 'translate(-50%,-180%) scale(1)', opacity: 0 }], { duration: 1600, easing: 'ease-out', fill: 'forwards' }).onfinish = () => el.remove();
}
function banner(html, ms = 2400) {
  const el = document.createElement('div'); el.className = 'banner'; el.innerHTML = html; $('#fx').append(el);
  el.animate([{ transform: 'translate(-50%,-50%) scale(2.2)', opacity: 0 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: .15 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: .85 }, { transform: 'translate(-50%,-70%) scale(.9)', opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' }).onfinish = () => el.remove();
}
function burst(at) {
  if (!at || reduced()) return;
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
  for (const p of n.players) {
    const op = E.byId(o, p.id); if (!op) continue;
    const d = p.stack - op.stack;
    const seatAt = anchor(p, 'seat'), betAt = anchor(p, 'bet');
    if (d < 0) fly(seatAt, E.isBetting(n) && p.bet > 0 && (n.street === o.street || n.hand !== o.hand) ? betAt : potAt, -d);
    if (streetChanged && op.bet > 0 && o.hand === n.hand) fly(anchor(op, 'bet'), potAt, op.bet, 120);
    if (d > 0) {
      if (E.handActive(o) || o.street !== n.street) { fly(potAt, seatAt, d, 500, { max: 8 }); setTimeout(() => floatText(seatAt, '+' + fmt(d)), 700); }
      else floatText(seatAt, '+' + fmt(d));
    }
    if (n.lastAct && n.lastAct !== o.lastAct && n.lastAct.pid === p.id && n.lastAct.kind === 'fold' && o.rev + 1 === n.rev) snd.fold();
  }
  if (n.street === 'idle' && o.street !== 'idle' && n.last && n.last.ids.length) {
    const names = n.last.ids.map(id => E.byId(n, id)?.name).filter(Boolean);
    const w = E.byId(n, n.last.ids[0]);
    const hand = n.last.hands && n.last.hands[n.last.ids[0]];
    setTimeout(() => {
      snd.win(); buzz([40, 30, 40]);
      banner(`${esc(names.join(' & '))}<small>${names.length > 1 ? 'split' : 'wins'} ${fmt(n.last.amt)}${hand ? ' with ' + esc(hand.toLowerCase()) : n.last.fold ? ', everyone folded' : ''}</small>`);
      if (w) burst(anchor(w, 'seat'));
    }, 500);
  }
  if (n.street !== o.street && ['flop', 'turn', 'river'].includes(n.street)) buzz(15);
  const act = controlledActor();
  if (act && n.turn === act.id && (o.turn !== n.turn || (E.dealing(o) && !E.dealing(n)))) {
    snd.turn(); buzz([30, 50, 30]);
    if (document.hidden) flashTitle();
  }
}
let titleTimer = null;
function flashTitle() {
  clearInterval(titleTimer); let k = 0;
  titleTimer = setInterval(() => { document.title = k++ % 2 ? 'Chip Table' : 'Your turn · Chip Table'; if (!document.hidden) { clearInterval(titleTimer); document.title = 'Chip Table'; } }, 900);
}

/* =====================================================================
   ACTION SHEET
   ===================================================================== */
function controlledActor() {
  if (!S || !S.turn || !E.isBetting(S) || E.dealing(S)) return null;
  const p = E.byId(S, S.turn); if (!p) return null;
  if (ui.local || p.id === me || (isGuest(p.id) && (mine() || isHost())) || (ui.actFor === p.id && isHost())) return p;
  return null;
}
let sheetKey = '';
function renderSheet(o, n) {
  const sh = $('#sheet');
  if (ui.watch) { sh.innerHTML = ''; return; }
  const actor = controlledActor();
  const key = [n.street, n.turn, actor?.id, n.hand, n.v?.stage].join('|');
  const changed = key !== sheetKey; sheetKey = key;
  if (changed && !(actor && ui.add > 0 && o && o.turn === n.turn)) ui.add = 0;
  if (changed) { ui.foldArm = 0; if (n.street !== 'showdown') ui.sel = []; if (ui.local && (!o || o.turn !== n.turn)) ui.localPeek = null; }
  sh.className = '';
  if (n.status !== 'live') sh.innerHTML = closedSheet();
  else if (n.v && n.v.stage === 'stuck') sh.innerHTML = stuckSheet(n);
  else if (actor) { sh.innerHTML = turnSheet(n, actor); sh.classList.add('mine'); }
  else if (n.street === 'showdown') sh.innerHTML = n.v ? vShowSheet(n) : showdownSheet(n);
  else if (E.isBetting(n)) sh.innerHTML = waitSheet(n);
  else sh.innerHTML = idleSheet(n);
  if (changed && actor) { sh.classList.remove('slide'); void sh.offsetWidth; sh.classList.add('slide'); }
  if (actor) updateBetUI();
}
function myCardsHTML(pid, n) {
  if (n.cfg.mode !== 'virtual') return '';
  const cards = holeCards(pid, n);
  if (!cards) return n.v && n.v.parts.includes(pid) ? `<div class="mycards">${cardHTML(null)}${cardHTML(null)}</div>` : '';
  const hidden = ui.local ? ui.localPeek !== pid : !ui.peek;
  return `<button class="mycards" data-do="peek" aria-label="${hidden ? 'Show my cards' : 'Hide my cards'}">${hidden ? cardHTML(null) + cardHTML(null) : cards.map(c => cardHTML(c)).join('')}</button>`;
}
function strengthHTML(pid, n) {
  if (n.cfg.mode !== 'virtual' || !n.cfg.cheat) return '';
  const cards = holeCards(pid, n); const board = boardOf(n);
  if (!cards || (ui.local ? ui.localPeek !== pid : !ui.peek)) return '';
  let t;
  if (!board.length) {
    const [a, b] = cards; const pair = C.rankOf(a) === C.rankOf(b), suited = C.suitOf(a) === C.suitOf(b);
    t = pair ? 'Pocket pair' : suited ? 'Suited' : '';
  } else { t = C.evaluate([...cards, ...board]).name.split(',')[0]; t = t[0].toUpperCase() + t.slice(1); }
  return t ? `<small class="str">${esc(t)}</small>` : '';
}
const CHIP_ICON = '<svg class="ci" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3.5M12 17.5V21M3 12h3.5M17.5 12H21"/></svg>';
const stackHTML = (v, id = '') => `<div class="mystack" aria-label="${fmt(v)} chips">${CHIP_ICON}<span class="num"${id ? ` id="${id}"` : ''}>${fmt(v)}</span></div>`;
/** The top row of the sheet: my cards, a headline, and my chips. */
function meRow(n, title = '', sub = '') {
  const p = mine();
  const who = (t, x) => `<div class="who">${t ? `<b>${t}</b>` : ''}${x}</div>`;
  if (ui.local) return who(title || 'Pass the phone', sub ? `<small>${sub}</small>` : '');
  if (!p) return who(title || 'You’re watching', sub ? `<small>${sub}</small>` : '') + `<button class="btn gold" data-do="sit">Take a seat</button>`;
  const busted = p.stack === 0 && !(E.handActive(n) && p.inHand && !p.folded);
  const status = p.out ? 'Sitting out' : busted ? 'Out of chips' : p.rb ? `Rebuy of ${fmt(p.rb)} next hand` : E.handActive(n) && !p.inHand ? 'You’re in next hand' : E.handActive(n) && p.folded ? 'You folded' : '';
  const line = sub || status;
  return `${myCardsHTML(me, n)}${who(title, (line ? `<small>${line}</small>` : '') + strengthHTML(me, n))}
    ${busted && (n.cfg.rebuys || isHost()) ? `<button class="btn gold" data-do="rebuy">Rebuy ${fmt(n.cfg.start)}</button>` : ''}
    ${stackHTML(p.stack)}`;
}
function waitSheet(n) {
  if (E.dealing(n)) return `<div class="srow">${meRow(n, esc($('#hint').textContent || 'Dealing…'))}</div>`;
  const t = E.byId(n, n.turn);
  const dl = E.deadline(n);
  const extra = [
    isHost() && !dl ? `<button class="btn ghost" data-do="clock">30s timer</button>` : '',
    t && !isGuest(t.id) && isOnline(t.id) && !isHost() ? `<button class="btn ghost" data-do="nudge">Nudge</button>` : '',
    t && isHost() && !isOnline(t.id) && !isGuest(t.id) ? `<button class="btn ghost" data-do="actfor">Play for them</button>` : '',
  ].join('');
  return `<div class="srow">${meRow(n, `${esc(t?.name)}’s turn`)}<span class="tmr" id="tmr"></span></div>
  ${extra ? `<div class="srow extra">${extra}</div>` : ''}`;
}
function idleSheet(n) {
  const enough = E.seated(n).filter(p => p.stack > 0 && !p.out).length >= 2;
  const canDeal = !!mine() || isHost() || ui.local;
  const nd = n.nextDealer ? E.byId(n, n.nextDealer) : E.nextFrom(n, n.dseat, p => p.stack > 0 && !p.out && !p.gone);
  const canShow = !ui.local && n.vlast && n.vlast.parts.includes(me) && !n.vlast.shown[me] && holeCards(me, n);
  const who = enough && nd ? (n.cfg.mode === 'virtual' ? `${esc(nd.name)} has the button` : `${esc(nd.name)} deals`) : '';
  return `<div class="srow">${meRow(n, '', ui.local ? '' : who)}</div>
  ${canShow ? `<div class="srow"><button class="btn ghost" data-do="showmine" style="flex:1">Show my cards</button></div>` : ''}
  ${ui.local && !enough ? `<div class="srow"><button class="btn gold big" data-do="addlocal">Add players</button></div>` : ''}
  ${canDeal && !(ui.local && !enough) ? `<div class="srow"><button class="btn gold big" data-do="deal" ${enough ? '' : 'disabled'}>${enough ? (n.hand ? 'Deal next hand' : 'Deal first hand') : 'Waiting for players…'}${ui.local && who ? `<small>${who}</small>` : ''}</button></div>
  ${!enough && !ui.local ? `<div class="srow"><small class="mute note">Friends scan the same QR code to join</small></div>` : ''}` : ''}`;
}
function showdownSheet(n) {
  const pi = n.pots.findIndex(pt => !pt.won); const pt = n.pots[pi];
  if (!pt) return '';
  const many = n.pots.filter(x => x.el.length > 1).length > 1;
  const sel = ui.sel.filter(id => pt.el.includes(id));
  const names = sel.map(id => E.byId(n, id)?.name);
  return `<div class="srow"><div class="who"><b>Who won${many ? (pi === 0 ? ' the main pot' : ` side pot ${pi}`) : ''}?</b><small>Tap two or more to split</small></div>${stackHTML(pt.amt)}</div>
  <div class="srow winners">${pt.el.map(id => { const p = E.byId(n, id); return `<button class="btn ${sel.includes(id) ? 'gold' : ''}" data-win="${esc(id)}">${esc(p.name)}</button>`; }).join('')}</div>
  <div class="srow"><button class="btn gold big" data-do="award" ${sel.length ? '' : 'disabled'}>${sel.length ? (sel.length > 1 ? `Split ${fmt(pt.amt)} ${names.length} ways` : `Pay ${fmt(pt.amt)} to ${esc(names[0])}`) : 'Pick the winner'}</button></div>`;
}
function vShowSheet(n) {
  const waiting = n.players.filter(p => E.live(p) && !n.v.shown[p.id]);
  return `<div class="srow">${meRow(n, 'Showing hands', waiting.length ? 'Waiting for ' + waiting.map(p => esc(p.name)).join(', ') : '')}</div>
  ${isHost() && waiting.some(p => !isOnline(p.id)) ? `<div class="srow extra"><button class="btn ghost" data-do="forfeit">Forfeit offline hands</button></div>` : ''}`;
}
function stuckSheet(n) {
  return `<div class="srow"><div class="who"><b>This hand can’t continue</b><small>${esc(n.v.bad || '')}</small></div></div>
  ${isHost() ? `<div class="srow"><button class="btn gold big" data-do="cancel">Cancel hand, return chips</button></div>` : ''}`;
}
function closedSheet() {
  return `<div class="srow"><div class="who"><b>Game over</b></div><button class="btn" data-do="ledger">Results</button><button class="btn gold" data-do="newgame">New game</button></div>`;
}
const KEYPAD_ICON = '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2.5"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/></svg>';
const CLEAR_ICON = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
function turnSheet(n, p) {
  const owe = Math.min(n.cb - p.bet, p.stack);
  const d = E.denoms(E.blinds(n).sb, E.blinds(n).bb);
  const raiseOK = E.canRaise(n, p);
  const forOther = ui.local || p.id !== me;
  const hidden = ui.local && ui.localPeek !== p.id && n.cfg.mode === 'virtual';
  const sub = forOther ? (ui.local ? (hidden ? 'Tap the cards to look' : '') : 'You’re playing for them') : '';
  return `<div class="srow">${myCardsHTML(p.id, n)}<div class="who"><b>${forOther ? `${esc(p.name)}’s turn` : 'Your turn'}</b>${sub ? `<small>${sub}</small>` : ''}${strengthHTML(p.id, n)}</div>
    <span class="tmr" id="tmr"></span>${stackHTML(p.stack, 'myStackNum')}</div>
  ${raiseOK ? `<div class="rack" id="tray">${d.map(v => `<button class="chipbtn" data-chip="${v}" aria-label="Add ${v}">${chipSVG(v)}</button>`).join('')}</div>
  <div class="srow quick"><button class="ic" data-q="type" aria-label="Type an amount">${KEYPAD_ICON}</button><button data-q="min">Min</button><button data-q="half">½ pot</button><button data-q="pot">Pot</button><button data-q="all">All in</button><button class="ic" data-q="clr" id="clrBtn" aria-label="Clear the chips" disabled>${CLEAR_ICON}</button></div>`
    : (p.acted && owe > 0 ? `<p class="mute note">The all-in was less than a full raise: call or fold.</p>` : '')}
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
  else if (total < minTo) pr = { label: `Smallest ${n.cb ? 'raise' : 'bet'} is ${fmt(minTo)}`, off: true };
  else pr = { label: n.cb ? `Raise to ${fmt(total)}` : `Bet ${fmt(total)}`, kind: 'raise', to: total };
  return { p, b, max, owe, minTo, total, pr };
}
function updateBetUI() {
  const m = betMath(); if (!m) return;
  const btn = $('#primary');
  if (btn) { btn.textContent = m.pr.label; btn.disabled = !!m.pr.off; btn.classList.toggle('allin', !!m.pr.allin); }
  const clr = $('#clrBtn'); if (clr) clr.disabled = !ui.add;
  $$('#tray .chipbtn').forEach(b => { b.disabled = ui.add >= m.p.stack; });
  const sn = $('#myStackNum'); if (sn) sn.textContent = fmt(m.p.stack - ui.add);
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
  if ((shake || nv !== v) && v > 0) { const a = $('#primary'); if (a) { a.classList.remove('shake'); void a.offsetWidth; a.classList.add('shake'); buzz(40); } }
  ui.add = nv; updateBetUI();
}
async function doPrimary(fromSwipe) {
  const m = betMath(); if (!m || m.pr.off) { buzz(60); return; }
  const pid = m.p.id;
  ui.add = 0; ui.actFor = null;
  if (m.pr.kind === 'raise') await dispatch('act', { pid, kind: 'raise', to: m.pr.to });
  else await dispatch('act', { pid, kind: m.pr.kind });
  if (fromSwipe) buzz(20);
}

$('#sheet').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || !S) return;
  if (b.dataset.chip) {
    const v = +b.dataset.chip, m = betMath(); if (!m) return;
    if (ui.add >= m.p.stack) return setAdd(ui.add + v, true);
    const before = ui.add;
    setAdd(ui.add + v);
    if (ui.add > before) { const r = b.getBoundingClientRect(); fly({ x: r.left + r.width / 2, y: r.top + r.height / 2 }, anchor(m.p, 'bet'), ui.add - before, 0, { max: 1 }); buzz(8); }
    return;
  }
  if (b.dataset.q) {
    const m = betMath(); if (!m) return; snd.click();
    if (b.dataset.q === 'type') return editAmount();
    const pot = E.potTotal(S), unit = E.denoms(m.b.sb, m.b.bb)[0];
    const r = x => Math.max(m.minTo, Math.round(x / unit) * unit);
    const to = { min: m.minTo, half: r(S.cb + (pot + m.owe) / 2), pot: r(S.cb + pot + m.owe), all: m.max, clr: m.p.bet }[b.dataset.q];
    return setAdd(Math.min(m.max, to) - m.p.bet);
  }
  if (b.dataset.win) { const id = b.dataset.win; ui.sel = ui.sel.includes(id) ? ui.sel.filter(x => x !== id) : [...ui.sel, id]; snd.click(); render(null, S); return; }
  const act = b.dataset.do;
  if (act === 'primary') return doPrimary();
  if (act === 'peek') {
    if (ui.local) { const p = controlledActor(); ui.localPeek = ui.localPeek ? null : (p ? p.id : null); }
    else { ui.peek = !ui.peek; store.set('ct-peek', ui.peek); }
    render(null, S); return;
  }
  if (act === 'fold') {
    const m = betMath(); if (!m) return;
    if (m.owe === 0 && Date.now() - ui.foldArm > 2500) { ui.foldArm = Date.now(); b.textContent = 'Fold? You can check'; b.classList.add('arm'); setTimeout(() => { if (b.isConnected) { b.textContent = 'Fold'; b.classList.remove('arm'); } }, 2500); return; }
    ui.add = 0; ui.actFor = null; await dispatch('act', { pid: m.p.id, kind: 'fold' }); return;
  }
  if (act === 'deal') { if (await dispatch('deal')) buzz(20); return; }
  if (act === 'award') { const pi = S.pots.findIndex(pt => !pt.won); const w = ui.sel.filter(id => S.pots[pi].el.includes(id)); if (await dispatch('award', { pot: pi, winners: w })) ui.sel = []; return; }
  if (act === 'rebuy') return dispatch('rebuy', { pid: me });
  if (act === 'sit') return showJoin();
  if (act === 'addlocal') { ui.addingLocal = true; prof = { name: '', av: '' }; return showJoin(); }
  if (act === 'actfor') { ui.actFor = S.turn; render(null, S); return; }
  if (act === 'clock') { await dispatch('clock', { pid: S.turn, secs: 30 }); return; }
  if (act === 'nudge') { net && net.pub(net.topics.fx, { k: 'nudge', to: S.turn, from: prof.name }); toast('Nudged'); b.disabled = true; return; }
  if (act === 'ledger') return openLedger(true);
  if (act === 'newgame') { showSetup(); return; }
  if (act === 'cancel') return confirmBox('Cancel this hand? Everyone gets the chips they put in back.', 'Cancel hand', () => dispatch('cancel'));
  if (act === 'forfeit') { for (const p of S.players.filter(p => E.live(p) && S.v && !S.v.shown[p.id] && !isOnline(p.id))) await dispatch('forfeit', { pid: p.id }); return; }
  if (act === 'showmine') { const k = hk[`${S.gid}:${S.hand}:${me}`]; if (k) await dispatch('show', { d: k.d }); return; }
});
function editAmount() {
  const m = betMath(); if (!m) return;
  const word = S.cb ? 'Raise to' : 'Bet';
  modal(`${head(word)}<input type="number" inputmode="numeric" class="bigin" id="amtIn" min="${m.minTo}" max="${m.max}" value="${ui.add ? m.total : m.minTo}" aria-label="${word}">
    <p class="mute range">${fmt(m.minTo)} to ${fmt(m.max)}</p><button class="btn gold big" id="amtOk">Done</button>`);
  const inp = $('#amtIn'); inp.focus(); inp.select();
  const done = () => { const v = +inp.value; closeModal(); const now = betMath(); if (now && now.p.id === m.p.id) setAdd(v ? Math.min(v, now.max) - now.p.bet : 0); };
  $('#amtOk').onclick = done;
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') done(); });
}
$('#seats').addEventListener('click', e => {
  const el = e.target.closest('.seat'); if (!el || !S) return;
  const id = el.dataset.id;
  if (S.street === 'showdown' && !S.v) {
    const pt = S.pots.find(p => !p.won);
    if (pt && pt.el.includes(id)) { ui.sel = ui.sel.includes(id) ? ui.sel.filter(x => x !== id) : [...ui.sel, id]; snd.click(); buzz(10); render(null, S); }
    return;
  }
  const p = E.byId(S, id);
  if (p) toast(`${p.name}: ${fmt(p.stack)} chips${p.bet ? `, ${fmt(p.bet)} bet` : ''}${!ui.local && !isGuest(id) && !isOnline(id) ? ', offline' : ''}`);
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
  const x = cv.getContext('2d'); x.fillStyle = '#ffffff'; x.fillRect(0, 0, cv.width, cv.height); x.fillStyle = '#0a0d12';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) x.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
  return cv;
}
function posterPNG(code, url) {
  const qr = qrCanvas(url, 12), W = 900, H = 1200, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d');
  x.fillStyle = '#0a0d12'; x.fillRect(0, 0, W, H);
  x.fillStyle = '#0b6b43'; x.beginPath(); x.ellipse(W / 2, H + 160, W * 0.75, 560, 0, 0, Math.PI * 2); x.fill();
  x.strokeStyle = '#151b25'; x.lineWidth = 34; x.stroke();
  x.fillStyle = '#f1f5f9'; x.textAlign = 'center'; x.font = '700 110px "Inter Tight", sans-serif'; x.fillText('Chip Table', W / 2, 160);
  x.fillStyle = '#8ef0c4'; x.font = '600 40px Figtree, sans-serif'; x.fillText('Scan to take a seat', W / 2, 230);
  const s = 640; x.fillStyle = '#ffffff'; x.fillRect((W - s) / 2 - 20, 280, s + 40, s + 40);
  x.imageSmoothingEnabled = false; x.drawImage(qr, (W - s) / 2, 300, s, s);
  x.fillStyle = '#e2e8f0'; x.font = '600 30px Inter, sans-serif'; x.fillText('Whoever scans first is the host', W / 2, 1050);
  x.fillStyle = '#8a95a5'; x.font = '600 32px "Inter Tight", sans-serif'; x.fillText(X.pretty(code), W / 2, 1110);
  return cv.toDataURL('image/png');
}
function openInvite(code = room, fromLanding = false) {
  const url = tableUrl(code);
  modal(`${head(fromLanding ? 'Your table’s QR code' : 'Invite players')}
    <p class="mute">${fromLanding ? 'Save it, print it or screenshot it. Scan it at every game night: whoever scans first is the host, everyone else joins.' : 'Friends scan this with their phone camera. No app, no account.'}</p>
    <div class="qrwrap" id="qrHere"></div>
    <div class="code">${esc(X.pretty(code))}</div>
    <p class="mute" style="text-align:center;font-size:14px">Only share this with your group: anyone with the code can join the table.</p>
    <div class="cols2"><button class="btn" id="qrSave">Save QR image</button><button class="btn" id="qrShare">Share link</button></div>
    ${fromLanding ? `<a class="btn gold big" style="margin-top:12px" href="?t=${encodeURIComponent(code)}">Open the table now</a>` : ''}`);
  $('#qrHere').append(qrCanvas(url));
  $('#qrSave').onclick = () => { const a = document.createElement('a'); a.href = posterPNG(code, url); a.download = 'chip-table-qr.png'; document.body.append(a); a.click(); a.remove(); toast('Saved. Print it or keep it in your photos'); };
  $('#qrShare').onclick = async () => {
    try { if (navigator.share) { await navigator.share({ title: 'Join my poker table', url }); return; } } catch { return; }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { toast(url, 6000); }
  };
}
$('#inviteBtn').onclick = () => ui.local ? toast('One-phone mode: just pass the phone around') : openInvite();
$('#handsBtn').onclick = () => openHands();

function openHands() {
  const H = [
    ['Royal flush', 'A K Q J 10, all one suit', 'As Ks Qs Js 10s', 5],
    ['Straight flush', 'Five in a row, all one suit', '9h 8h 7h 6h 5h', 5],
    ['Four of a kind', 'Four cards of the same rank', 'Qs Qh Qd Qc 7s', 4],
    ['Full house', 'Three of a kind plus a pair', 'Ks Kh Kd 4c 4s', 5],
    ['Flush', 'Any five of one suit', 'Ad Jd 8d 6d 2d', 5],
    ['Straight', 'Five in a row, any suits', '10s 9h 8d 7c 6s', 5],
    ['Three of a kind', 'Three cards of the same rank', '7s 7h 7d Kc 2s', 3],
    ['Two pair', 'Two different pairs', 'Js Jh 5d 5c As', 4],
    ['Pair', 'Two cards of the same rank', '9s 9h Ad 8c 3s', 2],
    ['High card', 'None of the above: your highest card plays', 'As Qh 8d 5c 2s', 1],
  ];
  const parse = t => { const r = C.RANKS.indexOf(t.slice(0, -1)); return 'shdc'.indexOf(t.slice(-1)) * 13 + r; };
  modal(`${head('Hand rankings')}<p class="cheat-note">Best at the top. Your hand is the best five cards from your two plus the five on the table. If two hands are the same kind, the higher cards win.</p>
  <ol class="hands">${H.map(([n, d, cs, k]) => `<li><span class="hname">${n}<small>${d}</small></span><span class="cards">${cs.split(' ').map((t, i) => cardHTML(parse(t), i >= k ? 'dim' : '')).join('')}</span></li>`).join('')}</ol>`);
}

$('#menuBtn').onclick = () => {
  const p = mine(), host = isHost();
  const hostQuiet = S && !ui.local && S.host !== me && p && Date.now() - (S.hostSeen || 0) > 180000 && !isOnline(S.host);
  const I = {
    ledger: '<path d="M5 20V11M12 20V4M19 20v-6"/>',
    log: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    rebuy: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    sitout: p && p.out ? '<path d="M8 5.5v13l10.5-6.5z"/>' : '<path d="M9 6v12M15 6v12"/>',
    seat: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    addlocal: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M19 8v6M16 11h6"/>',
    host: '<path d="M4 7h9M18 7h2M4 17h2M11 17h9"/><circle cx="15.5" cy="7" r="2.5"/><circle cx="8.5" cy="17" r="2.5"/>',
    claim: '<path d="M4 18h16M4.5 8l4 4L12 5l3.5 7 4-4L18 16H6z"/>',
    sound: ui.sound ? '<path d="M4 9.5v5h4l5 4v-13l-5 4z"/><path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11"/>' : '<path d="M4 9.5v5h4l5 4v-13l-5 4z"/><path d="M17 9.5l5 5M22 9.5l-5 5"/>',
    watch: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  };
  const tile = (m, t) => `<button data-m="${m}"><svg viewBox="0 0 24 24">${I[m]}</svg>${t}</button>`;
  modal(`${head(esc(S.cfg.name))}<div class="menu">
    ${tile('ledger', 'Chip counts')}
    ${tile('log', 'History')}
    ${S.undo && (host || S.undo.by === me) ? tile('undo', 'Undo') : ''}
    ${p && !ui.local && (S.cfg.rebuys || host) ? tile('rebuy', 'Rebuy') : ''}
    ${p && !ui.local ? tile('sitout', p.out ? 'Deal me in' : 'Sit out') : ''}
    ${p && !ui.local ? tile('seat', 'My seat') : ''}
    ${ui.local ? tile('addlocal', 'Add players') : ''}
    ${host || ui.local ? tile('host', 'Host') : ''}
    ${hostQuiet ? tile('claim', 'Be the host') : ''}
    ${tile('sound', ui.sound ? 'Sound on' : 'Muted')}
    ${tile('watch', ui.watch ? 'My seat view' : 'TV mode')}
  </div>
  ${p && !ui.local ? '<button class="menu-exit" data-m="leave">Leave the table</button>' : ''}
  ${ui.local ? '<button class="menu-exit" data-m="exitlocal">Close this table</button>' : ''}
  </div>`, e => {
    const b = e.target.closest('[data-m]'); if (!b) return;
    const m = b.dataset.m;
    if (m === 'invite') return openInvite();
    if (m === 'ledger') return openLedger();
    if (m === 'hands') return openHands();
    if (m === 'log') return openLog();
    if (m === 'undo') { closeModal(); return confirmBox(`Undo ${esc(S.undo.label)}?`, 'Undo', () => dispatch('undo')); }
    if (m === 'rebuy') { closeModal(); return dispatch('rebuy', { pid: me }); }
    if (m === 'sitout') { closeModal(); return dispatch('sitout', { pid: me, out: !p.out }); }
    if (m === 'seat') { closeModal(); return showJoin(); }
    if (m === 'host') return openHost();
    if (m === 'addlocal') { closeModal(); ui.addingLocal = true; prof = { name: '', av: '' }; return showJoin(); }
    if (m === 'claim') { closeModal(); return dispatch('host', { pid: me, claim: true }); }
    if (m === 'sound') { ui.sound = !ui.sound; store.set('ct-sound', ui.sound); closeModal(); toast(ui.sound ? 'Sound on' : 'Sound off'); return; }
    if (m === 'watch') { ui.watch = !ui.watch; document.body.classList.toggle('watch', ui.watch); closeModal(); if (!ui.watch && !mine()) showJoin(); else render(null, S); return; }
    if (m === 'leave') { closeModal(); return confirmBox('Leave the table? Your chips count in the results.', 'Leave', async () => { if (await dispatch('leave', { pid: me })) { ui.watch = false; showJoin(); } }); }
    if (m === 'exitlocal') { closeModal(); return confirmBox('Close this table? The chip counts will be wiped.', 'Close table', () => { store.del('ct-local'); location.href = location.pathname; }); }
  });
};
function confirmBox(text, yes, fn) {
  modal(`<p style="font-size:19px;margin:6px 0 18px">${text}</p><div class="cols2"><button class="btn" data-close>Never mind</button><button class="btn gold" id="cfYes">${esc(yes)}</button></div>`);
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
    <table class="led"><thead><tr><th>Player</th><th>Bought in</th><th>Now</th><th>Up or down</th></tr></thead><tbody>
    ${rows.map(r => `<tr><td><span class="mtok">${tokenSVG(r.av, r.name)}</span>${esc(r.name)}${r.here ? '' : ' <small class="mute">left</small>'}</td><td>${fmt(r.buyin)}</td><td>${fmt(r.now)}</td><td class="${r.net > 0 ? 'pos' : r.net < 0 ? 'neg' : ''}">${r.net > 0 ? '+' : ''}${money(r.net)}</td></tr>`).join('')}
    </tbody></table>
    ${settle.length ? `<h3>Settle up${cash ? '' : ' (in chips)'}</h3><ul class="loglist">${settle.map(t => `<li><b>${esc(t.from)}</b> pays <b>${esc(t.to)}</b> ${money(t.amt)}</li>`).join('')}</ul>` : ''}
    ${!cash ? '<p class="mute" style="font-size:14px;margin-top:10px">The host can set money per buy-in to see this in dollars.</p>' : ''}
    <div class="cols2"><button class="btn" id="copySum">Copy for the group chat</button>${S.status === 'closed' ? '<button class="btn gold" id="newG">Start a new game</button>' : isHost() ? '<button class="btn red" id="endG">End the game</button>' : '<button class="btn" data-close>Close</button>'}</div>`);
  $('#copySum').onclick = async () => { try { await navigator.clipboard.writeText(sum); toast('Copied'); } catch { toast('Couldn’t copy. Long-press to select instead'); } };
  const ng = $('#newG'); if (ng) ng.onclick = () => { closeModal(); showSetup(); };
  const eg = $('#endG'); if (eg) eg.onclick = () => { closeModal(); confirmBox('End the game for everyone? Results stay up, and the next person to scan can start a new game.', 'End game', () => dispatch('end')); };
}
function pillsHTML(id, opts, cur) { return `<div class="pills radio" id="${id}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(v) === String(cur) ? 'on' : ''}">${l}</button>`).join('')}</div>`; }
function openHost(openId) {
  const c = S.cfg, active = E.handActive(S);
  modal(`${head('Host controls')}
    <h3>Players</h3>
    ${E.seated(S).map(p => `<details class="prow" ${p.id === openId ? 'open' : ''}><summary><span class="mtok">${tokenSVG(p.av, p.name)}</span><span class="pinfo"><b>${esc(p.name)}</b>${p.id === S.host ? ' <small class="mute">host</small>' : ''}${!ui.local && !isGuest(p.id) && !isOnline(p.id) ? ' <small class="mute">offline</small>' : ''}</span><span class="num">${fmt(p.stack)}</span><svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></summary>
      <div class="ctl"><input type="number" inputmode="numeric" placeholder="chips" id="hp-${esc(p.id)}" aria-label="Chips for ${esc(p.name)}"><button data-h="set" data-id="${esc(p.id)}">Set chips</button><button data-h="rebuy" data-id="${esc(p.id)}">Add a buy-in</button><button data-h="dealer" data-id="${esc(p.id)}">Give the button</button>${p.id !== me && !ui.local && !isGuest(p.id) ? `<button data-h="host" data-id="${esc(p.id)}">Make host</button>` : ''}<button data-h="out" data-id="${esc(p.id)}">${p.out ? 'Deal in' : 'Sit out'}</button><button data-h="kick" data-id="${esc(p.id)}" class="danger">Remove</button></div></details>`).join('')}
    ${c.mode === 'real' || ui.local ? `<div class="row2" style="margin-top:10px;align-items:end"><label>Add a player without a phone<input id="hcGuest" maxlength="14" placeholder="Name"></label><button class="btn" id="hcAdd">Add</button></div>` : ''}
    <h3>This hand</h3>
    <div class="cols2"><button class="btn" id="hcUndo" ${S.undo ? '' : 'disabled'}>Undo last move</button><button class="btn" id="hcCancel" ${active ? '' : 'disabled'}>Cancel the hand</button></div>
    <h3>Settings</h3>
    <label>Table name<input id="hcName" maxlength="24" value="${esc(c.name)}"></label>
    <div class="row2"><label>Small blind<input id="hcSb" type="number" inputmode="numeric" value="${c.sb}"></label><label>Big blind<input id="hcBb" type="number" inputmode="numeric" value="${c.bb}"></label></div>
    <div class="row2"><label>Buy-in chips<input id="hcStart" type="number" inputmode="numeric" value="${c.start}"></label><label>Money per buy-in<input id="hcCash" type="number" inputmode="decimal" value="${c.cash || ''}" placeholder="optional"></label></div>
    <h3>Cards</h3>${pillsHTML('hcMode', [['real', 'Real deck'], ['virtual', 'The app deals']], c.mode)}
    <h3>Seats</h3>${pillsHTML('hcSeats', E.SEAT_CHOICES.map(n => [n, n]), c.seats)}
    <h3>Turn timer</h3>${pillsHTML('hcTimer', [[0, 'Off'], [20, '20s'], [30, '30s'], [45, '45s'], [60, '60s']], c.turnSecs)}
    <h3>Blinds go up</h3>${pillsHTML('hcLvl', [[0, 'Never'], [10, '10 min'], [15, '15 min'], [20, '20 min'], [30, '30 min']], c.levelMins)}
    <label class="switch"><input type="checkbox" id="hcRb" ${c.rebuys ? 'checked' : ''}><span>Allow rebuys</span></label>
    <label class="switch"><input type="checkbox" id="hcCheat" ${c.cheat ? 'checked' : ''}><span>Hand rankings button</span></label>
    <button class="btn gold" id="hcSave" style="width:100%;margin-top:8px">Save settings</button>
    ${c.levelMins ? `<button class="btn" id="hcPause" style="width:100%;margin-top:8px">${S.paused ? 'Restart the blind clock' : 'Pause the blind clock'}</button>` : ''}
    <button class="btn red" id="hcEnd" style="width:100%;margin-top:10px">End the game</button>`, e => {
    const pb = e.target.closest('.pills.radio button'); if (pb) { pb.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === pb)); return; }
    const b = e.target.closest('[data-h]'); if (!b) return;
    const id = b.dataset.id, h = b.dataset.h, p = E.byId(S, id);
    const inp = $('#hp-' + CSS.escape(id)); const v = +(inp?.value || 0);
    (async () => {
      if (h === 'set') { if (!inp.value) return toast('Type the chips first'); await dispatch('adjust', { pid: id, stack: v }); }
      if (h === 'rebuy') await dispatch('rebuy', { pid: id, amt: v || S.cfg.start });
      if (h === 'dealer') await dispatch('dealer', { pid: id });
      if (h === 'host') { await dispatch('host', { pid: id }); closeModal(); return; }
      if (h === 'out') await dispatch('sitout', { pid: id, out: !p.out });
      if (h === 'kick') return confirmBox(`Remove ${esc(p.name)}? Their chips count in the results.`, 'Remove', () => dispatch('leave', { pid: id }));
      openHost(id);
    })();
  });
  $('#hcSave').onclick = async () => {
    const cfg = { name: $('#hcName').value.trim() || c.name, sb: +$('#hcSb').value, bb: +$('#hcBb').value, start: +$('#hcStart').value, cash: +$('#hcCash').value || 0, levelMins: +radioVal('#hcLvl'), seats: +radioVal('#hcSeats'), turnSecs: +radioVal('#hcTimer'), mode: radioVal('#hcMode'), rebuys: $('#hcRb').checked, cheat: $('#hcCheat').checked };
    if (await dispatch('cfg', { cfg })) { toast('Saved'); if (room) rememberTable(room, cfg.name); closeModal(); }
  };
  const pz = $('#hcPause'); if (pz) pz.onclick = async () => { await dispatch('pause', { on: !S.paused }); openHost(); };
  const add = $('#hcAdd');
  if (add) add.onclick = async () => {
    const n = $('#hcGuest').value.trim(); if (!n) return;
    const used = new Set(E.seated(S).map(p => p.seat)); let seat = 0; while (used.has(seat)) seat++;
    const avs = new Set(E.seated(S).map(p => p.av));
    if (await dispatch('sit', { pid: 'g_' + rid(8), name: n, av: E.AVATARS.find(a => !avs.has(a)) || E.AVATARS[0], seat })) openHost();
  };
  $('#hcUndo').onclick = () => { closeModal(); confirmBox(`Undo ${esc(S.undo.label)}?`, 'Undo', () => dispatch('undo')); };
  $('#hcCancel').onclick = () => { closeModal(); confirmBox('Cancel this hand and give everyone their chips back?', 'Cancel hand', () => dispatch('cancel')); };
  $('#hcEnd').onclick = () => { closeModal(); confirmBox('End the game for everyone? You’ll see the final results and who owes whom.', 'End game', () => dispatch('end')); };
}

/* =====================================================================
   BOOT
   ===================================================================== */
let bootWaiting = false, bootTimer = null;
function bootDecide() { if (!bootWaiting) return; bootWaiting = false; clearTimeout(bootTimer); decide(); }
function decide() {
  if (!S || S.status !== 'live' || Date.now() - (S.ts || 0) > STALE_MS) {
    if (S && S.status === 'closed' && Date.now() - (S.endedAt || 0) < 2 * 3600e3) { show('game'); openLedger(true); return; }
    return showSetup();
  }
  if (mine() || isHost()) return enterGame();
  showJoin();
}
async function startOnline() {
  show('connecting');
  if (!X.available || !ident) { $('#connMsg').textContent = 'This browser can’t open secure tables. Open the link in Safari or Chrome.'; return; }
  if (room.length < 16) {
    $('#connMsg').textContent = 'This table link is from an older version. Make a new table QR code on the start page.';
    $('#connRetry').textContent = 'Go to the start page'; $('#connRetry').onclick = () => { location.href = location.pathname; }; $('#connRetry').classList.remove('hide');
    return;
  }
  $('#connMsg').textContent = 'Finding your table…';
  rk = await X.roomKeys(room);
  const cached = store.get('ct-t-' + room);
  net = makeNet();
  bootWaiting = true;
  const t0 = Date.now();
  const check = () => {
    if (!bootWaiting || net.gotState) return;
    if (net.connected && Date.now() - t0 > 600) {
      clearTimeout(bootTimer);
      bootTimer = setTimeout(() => {
        if (!bootWaiting) return;
        if (cached && cached.st && !S && Date.now() - (cached.st.ts || 0) < STALE_MS) { S = cached.st; Senv = cached.env; net.pubState(); }
        bootDecide();
      }, 1800);
      return;
    }
    if (Date.now() - t0 > 12000) {
      $('#connMsg').textContent = 'Can’t reach the chip servers. Check your internet connection.';
      $('#connRetry').classList.remove('hide');
      return;
    }
    setTimeout(check, 200);
  };
  check();
}
$('#connRetry').onclick = () => location.reload();

function startLocal() {
  ui.local = true; room = '';
  S = store.get('ct-local');
  if (S && S.status === 'live' && S.v1 === 2) { enterGame(); return; }
  S = null; showSetup();
}

(async () => {
  try { ident = await X.identity(); me = ident.kid; }
  catch { ident = null; me = 'u' + rid(12); }
  if (room) { rememberTable(room, store.get('ct-tables', []).find(t => t.code === room)?.name || ''); startOnline(); }
  else if (qs.get('local')) startLocal();
  else { renderLanding(); show('landing'); }
})();
window.addEventListener('beforeunload', () => { try { net && net.stop(); } catch {} });
// for automated tests
window.__ct = { get S() { return S; }, dispatch, ui, get me() { return me; } };
