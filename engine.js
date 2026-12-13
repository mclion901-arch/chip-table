// Chip Table game engine: pure functions, no DOM, no network.
// Every change to the table is an action applied by apply(state, action). Every phone runs
// this same code and checks every action it receives, so a phone can only do what the
// rules (and its seat) allow.
import * as C from './cards.js';

export const STREETS = ['preflop', 'flop', 'turn', 'river'];
export const ALL_DENOMS = [1, 5, 25, 100, 500, 1000, 5000, 25000, 100000];
/** Player colours: each player is a chip. */
export const AVATARS = ['red', 'blue', 'green', 'black', 'purple', 'orange', 'pink', 'teal', 'ivory', 'yellow'];
const LEVELS = [1, 2, 3, 4, 6, 8, 10, 15, 20, 30, 40, 60, 80, 100, 150, 200, 300, 400];
export const SEAT_CHOICES = [3, 4, 5, 6, 7, 8];

export const clone = o => JSON.parse(JSON.stringify(o));
export const isBetting = s => !!s && STREETS.includes(s.street);
export const handActive = s => isBetting(s) || (s && s.street === 'showdown');
/** Virtual cards are being shuffled, dealt or turned over: nobody can bet yet. */
export const dealing = s => !!(s && s.v && s.v.stage !== 'bet' && s.v.stage !== 'show');
export const canAct = p => p.inHand && !p.folded && !p.allIn && !p.gone;
export const live = p => p.inHand && !p.folded;
export const byId = (s, id) => s.players.find(p => p.id === id);
export const seated = s => s.players.filter(p => !p.gone);
export const isGuest = id => String(id).startsWith('g_');
const isHost = (s, a) => s.host === a.by;
const isSeated = (s, id) => seated(s).some(p => p.id === id);

/** Five tray chips that suit the blinds, smallest first. */
export function denoms(sb, bb) {
  const base = Math.max(1, sb || Math.floor(bb / 2) || 1);
  let i = 0;
  while (i < ALL_DENOMS.length - 1 && ALL_DENOMS[i + 1] <= base) i++;
  i = Math.max(0, Math.min(i, ALL_DENOMS.length - 5));
  return ALL_DENOMS.slice(i, i + 5);
}
/** Split an amount into chips, biggest first, for drawing stacks. */
export function breakdown(n, set = ALL_DENOMS) {
  const out = [];
  n = Math.max(0, Math.floor(Number(n) || 0));
  for (const d of [...set].sort((a, b) => b - a)) { const k = Math.floor(n / d); if (k) { out.push([d, k]); n -= k * d; } }
  return out;
}
function nice(x) {
  if (x <= 1) return 1;
  const m = 10 ** Math.floor(Math.log10(x));
  let best = m;
  for (const st of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (Math.abs(st * m - x) < Math.abs(best - x)) best = st * m;
  return Math.round(best);
}
export function blindsAt(cfg, level) {
  if (!level) return { sb: cfg.sb, bb: cfg.bb };
  const bb = nice(cfg.bb * LEVELS[Math.min(level, LEVELS.length - 1)]);
  const sb = cfg.sb === 0 ? 0 : Math.max(1, Math.round(bb * cfg.sb / cfg.bb));
  return { sb, bb };
}
export const blinds = s => blindsAt(s.cfg, s.level || 0);
export const potTotal = s => s.players.reduce((a, p) => a + p.contrib, 0);
export const potCollected = s => s.street === 'showdown'
  ? (s.pots || []).filter(p => !p.won).reduce((a, p) => a + p.amt, 0)
  : s.players.reduce((a, p) => a + p.contrib - p.bet, 0);

/** Next player clockwise (by seat number) after `seat` that matches pred. */
export function nextFrom(s, seat, pred) {
  const P = s.players.filter(p => pred(p)).sort((a, b) => a.seat - b.seat);
  if (!P.length) return null;
  return P.find(p => p.seat > seat) || P[0];
}

const cleanName = (v, n = 14) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
export function newPlayer(id, name, av, seat, stack) {
  return { id, name, av: AVATARS.includes(av) ? av : AVATARS[0], seat, stack, bet: 0, contrib: 0, inHand: false, folded: false, allIn: false, acted: false, out: false, gone: false, buyin: stack, rb: 0, won: 0 };
}
export function defaultCfg() {
  return { name: 'Poker night', start: 1000, sb: 5, bb: 10, levelMins: 0, rebuys: true, seats: 6, cash: 0, turnSecs: 0, cheat: true, mode: 'real' };
}
function sanitizeCfg(c, old = defaultCfg()) {
  const n = { ...old };
  if (c.name != null) n.name = cleanName(c.name, 24) || old.name;
  for (const k of ['start', 'sb', 'bb', 'levelMins', 'seats', 'turnSecs']) if (c[k] != null) n[k] = Math.floor(Number(c[k]) || 0);
  if (c.cash != null) n.cash = Math.max(0, Math.min(1e6, Number(c.cash) || 0));
  if (c.rebuys != null) n.rebuys = !!c.rebuys;
  if (c.cheat != null) n.cheat = !!c.cheat;
  if (c.mode != null) n.mode = c.mode === 'virtual' ? 'virtual' : 'real';
  n.start = Math.max(1, Math.min(1e9, n.start));
  n.bb = Math.max(1, Math.min(1e8, n.bb));
  n.sb = Math.max(0, Math.min(n.bb, n.sb));
  n.levelMins = Math.max(0, Math.min(240, n.levelMins));
  n.turnSecs = Math.max(0, Math.min(300, n.turnSecs));
  n.seats = Math.max(3, Math.min(8, n.seats));
  return n;
}

function log(s, m) { s.log = [{ t: s.ts, m }, ...(s.log || [])].slice(0, 100); }

// ---------------- reducers ----------------
const R = {};

R.setup = (s, a) => {
  if (s.status === 'live' && s.host && a.by !== s.host && a.ts - (s.ts || 0) < 10 * 3600e3) return 'A game is already running at this table';
  const cfg = sanitizeCfg(a.cfg || {});
  const n = {
    v1: 2, gid: a.id, status: 'live', host: a.by, hostSeen: a.ts, created: a.ts, cfg, local: !!a.local,
    players: [], left: [], level: 0, levelAt: null, paused: false,
    dseat: -1, nextDealer: null, turn: null, street: 'idle', cb: 0, mr: cfg.bb, hand: 0,
    pots: [], sbId: null, bbId: null, last: null, log: [], undo: null, v: null, vlast: null,
  };
  if (a.seat != null) n.players.push(newPlayer(a.by, cleanName(a.name) || 'Host', a.av, Math.max(0, Math.min(cfg.seats - 1, a.seat | 0)), cfg.start));
  Object.keys(s).forEach(k => delete s[k]);
  Object.assign(s, n);
  log(s, `${cleanName(a.name) || 'Host'} set up the table: ${cfg.start} chips, blinds ${cfg.sb}/${cfg.bb}${cfg.mode === 'virtual' ? ', virtual cards' : ''}`);
};

R.sit = (s, a) => {
  if (a.pid !== a.by && !(isHost(s, a) && isGuest(a.pid))) return 'You can only take a seat for yourself';
  if (isGuest(a.pid) && s.cfg.mode === 'virtual' && !s.local) return 'Players without a phone can only join real-card games';
  const name = cleanName(a.name) || 'Player';
  const seat = a.seat | 0;
  const p = byId(s, a.pid);
  if (seat < 0 || seat >= s.cfg.seats) return 'Pick a seat';
  if (seated(s).find(q => q.seat === seat && q.id !== a.pid)) return 'That seat was just taken. Pick another.';
  const av = AVATARS.includes(a.av) ? a.av : AVATARS[0];
  if (p && !p.gone) {
    if (p.seat !== seat && p.inHand && handActive(s)) return 'You can move seats between hands';
    p.name = name; p.av = av; p.seat = seat;
    s.players.sort((x, y) => x.seat - y.seat);
    return;
  }
  if (seated(s).length >= s.cfg.seats) return 'The table is full';
  if (p && p.gone) return 'Wait for this hand to finish, then sit back down';
  const back = (s.left || []).findIndex(l => l.id === a.pid);
  const np = newPlayer(a.pid, name, av, seat, s.cfg.start);
  if (back >= 0) { const l = s.left[back]; np.stack = l.cashout; np.buyin = l.buyin; s.left.splice(back, 1); }
  s.players.push(np);
  s.players.sort((x, y) => x.seat - y.seat);
  log(s, back >= 0 ? `${name} is back with ${np.stack}` : `${name} sits down with ${np.stack}`);
};

function removePlayer(s, p, why) {
  if (handActive(s) && p.inHand) {
    if (!p.folded && (isBetting(s) || s.street === 'showdown')) {
      p.folded = true;
      if (s.turn === p.id && !dealing(s)) afterAct(s, p);
      else if (s.players.filter(live).length === 1) winByFold(s);
      else if (s.street === 'showdown' && s.v) trySettle(s);
    }
    p.gone = true; // their chips stay in the pot until the hand ends
  } else {
    s.players = s.players.filter(q => q !== p);
  }
  (s.left = s.left || []).push({ id: p.id, name: p.name, av: p.av, buyin: p.buyin, cashout: p.stack });
  if (s.host === p.id) { const h = seated(s).find(q => !isGuest(q.id)); if (h) s.host = h.id; }
  log(s, `${p.name} ${why} with ${p.stack}`);
}
R.leave = (s, a) => {
  const p = byId(s, a.pid); if (!p || p.gone) return 'Not seated';
  if (a.pid !== a.by && !isHost(s, a)) return 'Only the host can remove players';
  removePlayer(s, p, a.pid === a.by ? 'left' : 'was removed');
};

R.cfg = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can change settings';
  const old = s.cfg;
  const c = sanitizeCfg(a.cfg || {}, old);
  c.seats = Math.max(c.seats, ...seated(s).map(p => p.seat + 1));
  if (c.mode !== old.mode) {
    if (handActive(s)) return 'Change between real and virtual cards between hands';
    if (c.mode === 'virtual' && !s.local && seated(s).some(p => isGuest(p.id))) return 'Remove players without a phone before switching to virtual cards';
  }
  s.cfg = c;
  if (c.sb !== old.sb || c.bb !== old.bb) { s.level = 0; s.levelAt = null; }
  if (c.levelMins !== old.levelMins) s.levelAt = null;
  log(s, `Settings updated: blinds ${c.sb}/${c.bb}${c.mode !== old.mode ? (c.mode === 'virtual' ? ', virtual cards' : ', real cards') : ''}`);
};

R.host = (s, a) => {
  const p = byId(s, a.pid); if (!p || p.gone || isGuest(p.id)) return 'Pick a player with a phone';
  if (!isHost(s, a)) {
    // anyone seated can take over if the host has gone quiet for 3 minutes
    if (!a.claim || a.pid !== a.by) return 'Only the host can do that';
    if (a.ts - (s.hostSeen || 0) < 180000) return 'The host was active in the last 3 minutes';
  }
  s.host = p.id; s.hostSeen = a.ts; log(s, `${p.name} is now the host`);
};

R.sitout = (s, a) => {
  const p = byId(s, a.pid); if (!p) return 'Not seated';
  if (a.pid !== a.by && !isHost(s, a) && !isGuest(a.pid)) return 'Only the host can do that';
  p.out = !!a.out; log(s, `${p.name} ${p.out ? 'sits out' : 'is back in'}`);
};

R.rebuy = (s, a) => {
  const p = byId(s, a.pid); if (!p || p.gone) return 'Not seated';
  if (a.pid !== a.by && !isHost(s, a)) return 'Only the host can add chips for someone else';
  if (!s.cfg.rebuys && !isHost(s, a)) return 'The host has turned rebuys off';
  const amt = Math.max(1, Math.min(1e9, Math.floor(Number(a.amt) || 0) || s.cfg.start));
  if (!isHost(s, a) && amt !== s.cfg.start) return 'Rebuys are for the buy-in amount';
  if (handActive(s) && p.inHand && !p.folded) { p.rb += amt; log(s, `${p.name} rebuys ${amt} (after this hand)`); return; }
  p.stack += amt; p.buyin += amt; log(s, `${p.name} rebuys ${amt}`);
};

R.adjust = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can do that';
  const p = byId(s, a.pid); if (!p) return 'Not seated';
  if (handActive(s) && p.inHand && !p.folded) return 'Wait until the hand is over';
  const v = Math.max(0, Math.min(1e9, Math.floor(Number(a.stack) || 0)));
  log(s, `Host set ${p.name}'s chips from ${p.stack} to ${v}`); p.stack = v;
};

R.dealer = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can move the button';
  const p = byId(s, a.pid); if (!p) return 'Not seated';
  s.nextDealer = p.id; log(s, `${p.name} will deal next`);
};

R.pause = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can do that';
  if (!s.cfg.levelMins) return 'The blinds aren’t on a clock';
  if (a.on && !s.paused) { s.paused = a.ts; log(s, 'Blind clock paused'); }
  else if (!a.on && s.paused) { if (s.levelAt) s.levelAt += a.ts - s.paused; s.paused = false; log(s, 'Blind clock running'); }
};

function post(p, amt) {
  const x = Math.max(0, Math.min(amt, p.stack));
  p.stack -= x; p.bet += x; p.contrib += x;
  if (p.stack === 0) p.allIn = true;
  return x;
}

R.deal = (s, a) => {
  if (!isHost(s, a) && !isSeated(s, a.by)) return 'Take a seat first';
  if (handActive(s)) return 'A hand is already going';
  s.players = s.players.filter(p => !p.gone);
  s.players.forEach(p => { if (p.rb) { p.stack += p.rb; p.buyin += p.rb; p.rb = 0; } });
  if (s.cfg.levelMins > 0) {
    const per = s.cfg.levelMins * 60000;
    if (!s.levelAt) s.levelAt = a.ts;
    else if (!s.paused && a.ts - s.levelAt >= per) {
      const up = Math.floor((a.ts - s.levelAt) / per);
      s.level += up; s.levelAt += up * per;
      const b = blinds(s); log(s, `Blinds go up to ${b.sb}/${b.bb}`);
    }
  }
  const elig = s.players.filter(p => p.stack > 0 && !p.out);
  if (elig.length < 2) return 'You need at least 2 players with chips';
  s.players.forEach(p => Object.assign(p, { bet: 0, contrib: 0, folded: false, allIn: false, acted: false, won: 0, inHand: elig.includes(p) }));
  const inn = p => p.inHand;
  s.prevDseat = s.dseat;
  const nd = s.nextDealer && byId(s, s.nextDealer);
  const dealer = nd && nd.inHand ? nd : nextFrom(s, s.dseat, inn);
  s.nextDealer = null;
  s.dseat = dealer.seat;
  const sbP = elig.length === 2 ? dealer : nextFrom(s, dealer.seat, inn);
  const bbP = nextFrom(s, sbP.seat, inn);
  const b = blinds(s);
  post(sbP, b.sb); post(bbP, b.bb);
  s.sbId = sbP.id; s.bbId = bbP.id;
  s.hand++; s.street = 'preflop'; s.pots = []; s.last = null; s.runout = false; s.clock = null; s.vlast = null;
  s.cb = Math.max(sbP.bet, bbP.bet); s.mr = b.bb;
  const first = nextFrom(s, bbP.seat, canAct);
  s.turn = first ? first.id : null;
  log(s, `Hand ${s.hand}: ${dealer.name} deals. Blinds ${sbP.name} ${sbP.bet}, ${bbP.name} ${bbP.bet}`);
  if (s.cfg.mode === 'virtual') {
    // deal order: clockwise from the player left of the dealer
    const parts = []; let cur = dealer.seat;
    for (let i = 0; i < elig.length; i++) { const p = nextFrom(s, cur, inn); parts.push(p.id); cur = p.seat; }
    s.v = { parts, stage: 'shuffle', step: 0, deck: null, cur: {}, pre: {}, holes: {}, board: [], shown: {}, bad: null };
    return; // betting starts once everyone has their cards
  }
  s.v = null;
  if (roundDone(s)) nextStreet(s);
};

export function roundDone(s) {
  const A = s.players.filter(canAct);
  return A.every(p => p.bet === s.cb && (p.acted || A.length === 1));
}

function winByFold(s) {
  const w = s.players.find(live);
  const tot = potTotal(s);
  w.stack += tot; w.won = tot;
  s.players.forEach(p => { p.bet = 0; p.contrib = 0; });
  s.last = { ids: [w.id], amt: tot, fold: true };
  log(s, `${w.name} wins ${tot}`);
  finish(s);
}
function finish(s) {
  if (s.v) s.vlast = { parts: s.v.parts, holes: s.v.holes, board: s.v.board, shown: s.v.shown, names: s.v.names || {} };
  s.v = null;
  s.street = 'idle'; s.turn = null; s.pots = []; s.cb = 0; s.clock = null;
  s.players.forEach(p => { p.bet = 0; p.contrib = 0; p.acted = false; });
}

function afterAct(s, p) {
  if (s.players.filter(live).length === 1) return winByFold(s);
  if (roundDone(s)) return nextStreet(s);
  const n = nextFrom(s, p.seat, canAct);
  s.turn = n ? n.id : null;
  if (!n) nextStreet(s);
}

function nextStreet(s) {
  s.players.forEach(p => { p.bet = 0; p.acted = false; });
  s.cb = 0; s.mr = blinds(s).bb;
  const A = s.players.filter(canAct);
  const i = STREETS.indexOf(s.street);
  if (i === 3 || (A.length <= 1 && !s.v)) { s.runout = i < 3; return showdown(s); }
  if (A.length <= 1) s.runout = true;
  s.street = STREETS[i + 1];
  log(s, s.street[0].toUpperCase() + s.street.slice(1));
  if (s.v) {
    // the phones turn the next cards over before anyone bets
    s.turn = null;
    s.v.stage = s.street; s.v.step = 0;
    advance(s);
    return;
  }
  const n = nextFrom(s, s.dseat, canAct);
  s.turn = n.id;
}

function showdown(s) {
  s.street = 'showdown'; s.turn = null;
  const P = s.players;
  const levels = [...new Set(P.filter(p => live(p) && p.contrib > 0).map(p => p.contrib))].sort((a, b) => a - b);
  let prev = 0; const pots = [];
  for (const lv of levels) {
    let amt = 0;
    P.forEach(p => { amt += Math.max(0, Math.min(p.contrib, lv) - prev); });
    const el = P.filter(p => live(p) && p.contrib >= lv).map(p => p.id);
    const last = pots[pots.length - 1];
    if (last && last.el.join() === el.join()) last.amt += amt; else pots.push({ amt, el, won: false });
    prev = lv;
  }
  P.forEach(p => { if (p.contrib > prev) p.stack += p.contrib - prev; p.contrib = 0; p.bet = 0; });
  pots.forEach(pt => {
    if (pt.el.length === 1) {
      const p = byId(s, pt.el[0]); p.stack += pt.amt; pt.won = true;
      log(s, `${p.name} gets ${pt.amt} back (nobody could match it)`);
    }
  });
  s.pots = pots;
  log(s, 'Showdown');
  if (s.v) { s.v.stage = 'show'; trySettle(s); return; }
  if (pots.every(p => p.won)) { s.last = { ids: [], amt: 0 }; finish(s); }
}

/* ---------- betting ---------- */
R.act = (s, a) => {
  if (!isBetting(s)) return 'No betting right now';
  if (dealing(s)) return 'Wait for the cards';
  if (s.turn !== a.pid) return 'It is not that player’s turn';
  if (a.by !== a.pid && !isHost(s, a) && !(isGuest(a.pid) && isSeated(s, a.by))) return 'You can’t act for that player';
  const p = byId(s, a.pid);
  if (!p || !canAct(p)) return 'That player cannot act';
  const owe = s.cb - p.bet;
  const max = p.bet + p.stack;
  if (a.kind === 'fold') { p.folded = true; log(s, `${p.name} folds`); }
  else if (a.kind === 'check') { if (owe > 0) return `You need to call ${Math.min(owe, p.stack)}`; log(s, `${p.name} checks`); }
  else if (a.kind === 'call') {
    if (owe <= 0) log(s, `${p.name} checks`);
    else { const x = post(p, owe); log(s, `${p.name} calls ${x}${p.allIn ? ' and is all in' : ''}`); }
  } else if (a.kind === 'raise') {
    const to = Math.min(Math.floor(Number(a.to) || 0), max);
    if (to <= s.cb) return 'That is not a raise';
    // an all-in that was less than a full raise doesn't give the betting back to players who already acted
    if (p.acted) return 'You can only call or fold: the last all-in wasn’t a full raise';
    if (!canRaise(s, p)) return 'Everyone else is all in: you can only call or fold';
    const inc = to - s.cb;
    if (inc < s.mr && to < max) return `The smallest ${s.cb ? 'raise is to' : 'bet is'} ${s.cb + s.mr}`;
    const wasBet = s.cb === 0;
    post(p, to - p.bet);
    if (inc >= s.mr) { s.mr = inc; s.players.forEach(q => { if (q !== p) q.acted = false; }); }
    s.cb = to;
    s.aggr = p.id;
    log(s, `${p.name} ${wasBet ? 'bets' : 'raises to'} ${to}${p.allIn ? ' (all in)' : ''}`);
  } else return 'Unknown action';
  p.acted = true;
  s.lastAct = { pid: p.id, kind: a.kind, amt: p.bet };
  afterAct(s, p);
};
export function canRaise(s, p) {
  return !p.acted && p.bet + p.stack > s.cb && s.players.some(q => q !== p && canAct(q));
}

R.award = (s, a) => {
  if (s.street !== 'showdown' || s.v) return 'Nothing to award';
  if (!isHost(s, a) && !isSeated(s, a.by)) return 'Take a seat first';
  const pt = s.pots[a.pot | 0]; if (!pt || pt.won) return 'That pot is already paid';
  const w = [...new Set(Array.isArray(a.winners) ? a.winners : [])].filter(id => pt.el.includes(id));
  if (!w.length) return 'Pick who won';
  pay(s, pt, w);
  if (s.pots.every(p => p.won)) {
    s.last = { ids: s.players.filter(p => p.won > 0).map(p => p.id), amt: s.pots.reduce((x, p) => x + p.amt, 0) };
    finish(s);
  }
};
function pay(s, pt, w, why = '') {
  // odd chips go to the first winners clockwise from the button
  w.sort((x, y) => ((byId(s, x).seat - s.dseat - 1 + 100) % 100) - ((byId(s, y).seat - s.dseat - 1 + 100) % 100));
  const share = Math.floor(pt.amt / w.length); let rem = pt.amt - share * w.length;
  w.forEach(id => { const p = byId(s, id); const g = share + (rem > 0 ? 1 : 0); if (rem > 0) rem--; p.stack += g; p.won += g; });
  pt.won = true;
  const names = w.map(id => byId(s, id).name);
  log(s, (w.length > 1 ? `${names.join(' & ')} split ${pt.amt}` : `${names[0]} wins ${pt.amt}`) + why);
}

/* ---------- timers ---------- */
export function deadline(s) {
  if (!isBetting(s) || !s.turn || dealing(s)) return null;
  if (s.clock && s.clock.pid === s.turn) return s.clock.until;
  if (s.cfg.turnSecs > 0 && s.turnAt) return s.turnAt + s.cfg.turnSecs * 1000;
  return null;
}
R.clock = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can start a timer';
  if (!isBetting(s) || dealing(s) || s.turn !== a.pid) return 'It is no longer their turn';
  const p = byId(s, a.pid);
  const secs = Math.max(5, Math.min(120, Math.floor(Number(a.secs) || 30)));
  s.clock = { pid: a.pid, until: a.ts + secs * 1000, start: a.ts };
  log(s, `Host put ${p.name} on a ${secs}s clock`);
};
R.timeout = (s, a) => {
  const d = deadline(s);
  if (!d || s.turn !== a.pid) return 'No timer running';
  if (a.ts < d - 1500) return 'Still has time';
  const p = byId(s, a.pid);
  const kind = s.cb - p.bet > 0 ? 'fold' : 'check';
  if (kind === 'fold') p.folded = true;
  p.acted = true;
  log(s, `${p.name} ran out of time and ${kind === 'fold' ? 'folds' : 'checks'}`);
  s.lastAct = { pid: p.id, kind, amt: p.bet };
  afterAct(s, p);
};

/* ---------- virtual cards: shuffle, deal, turn over, show ---------- */
// A tiny non-cryptographic hash, only to spot an unlock made from out-of-date values.
function fnv(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); }
export const baseOf = (v, positions) => fnv(positions.map(k => v.cur[k] || '').join('|'));
/** Deck positions this player still has to unlock in the current stage. */
export function needs(s, pid) {
  const v = s.v; if (!v) return [];
  const L = C.layout(v.parts.length);
  if (v.stage === 'holes') return L.holes.filter(k => C.holeOwner(v.parts, k) !== pid);
  if (['flop', 'turn', 'river'].includes(v.stage)) return L[v.stage].filter(k => !(v.pre[pid] || []).includes(k));
  return [];
}
/** Positions a folded player can unlock ahead of time, so they can put their phone away. */
export function futurePositions(s, pid) {
  const v = s.v; if (!v || !v.deck) return [];
  const L = C.layout(v.parts.length);
  const shown = v.board.length === 0 ? 0 : v.board.length === 3 ? 1 : v.board.length === 4 ? 2 : 3;
  // streets not yet turned over, minus one being turned over right now
  return ['flop', 'turn', 'river'].slice(shown).filter(st => st !== v.stage)
    .flatMap(st => L[st]).filter(k => !(v.pre[pid] || []).includes(k));
}
function advance(s) {
  const v = s.v;
  while (v.step < v.parts.length && needs(s, v.parts[v.step]).length === 0) v.step++;
  if (v.step >= v.parts.length) completeStage(s);
}
function completeStage(s) {
  const v = s.v, L = C.layout(v.parts.length);
  if (v.stage === 'holes') {
    L.holes.forEach(k => { v.holes[k] = v.cur[k]; });
    v.stage = 'bet';
    if (roundDone(s)) nextStreet(s);
    return;
  }
  const cards = L[v.stage].map(k => C.decodeCard(v.cur[k]));
  if (cards.some(c => c < 0) || new Set([...v.board, ...cards]).size !== v.board.length + cards.length) {
    v.bad = 'A phone sent bad card data, so this hand can’t continue. The host can cancel it and everyone gets their chips back.';
    v.stage = 'stuck'; log(s, 'Card reveal failed: the hand is stuck');
    return;
  }
  v.board.push(...cards);
  log(s, `Board: ${v.board.map(C.cardLabel).join(' ')}`);
  v.stage = 'bet';
  const A = s.players.filter(canAct);
  if (A.length <= 1) return nextStreet(s);
  const n = nextFrom(s, s.dseat, canAct);
  s.turn = n ? n.id : null;
  if (!n) nextStreet(s);
}
const hexList = (x, n) => Array.isArray(x) && x.length === n && x.every(h => typeof h === 'string' && C.HEX_RE.test(h));
R.shuffle = (s, a) => {
  const v = s.v;
  if (!v || v.stage !== 'shuffle') return 'Not shuffling now';
  if (v.parts[v.step] !== a.by) return 'Not your turn to shuffle';
  if (!hexList(a.deck, 52) || new Set(a.deck).size !== 52) return 'Bad shuffle';
  v.deck = a.deck; v.step++;
  if (v.step >= v.parts.length) {
    const L = C.layout(v.parts.length);
    v.deck = v.deck.slice(0, L.size);
    v.deck.forEach((h, k) => { v.cur[k] = h; });
    v.stage = 'holes'; v.step = 0;
    advance(s);
  }
};
R.unlock = (s, a) => {
  const v = s.v;
  if (!v || !['holes', 'flop', 'turn', 'river'].includes(v.stage)) return 'Nothing to unlock';
  if (v.parts[v.step] !== a.by) return 'Not your turn to unlock';
  const need = needs(s, a.by);
  if (a.base !== baseOf(v, need)) return 'stale';
  if (!a.vals || typeof a.vals !== 'object' || need.some(k => !C.HEX_RE.test(String(a.vals[k] ?? ''))) || Object.keys(a.vals).length !== need.length) return 'Bad unlock';
  need.forEach(k => { v.cur[k] = a.vals[k]; });
  if (v.stage !== 'holes') v.pre[a.by] = [...(v.pre[a.by] || []), ...need];
  v.step++;
  advance(s);
};
R.prekey = (s, a) => {
  const v = s.v; const p = byId(s, a.by);
  if (!v || !p || !p.folded || !v.parts.includes(a.by) || !v.deck) return 'Not now';
  const fut = futurePositions(s, a.by);
  const keys = Object.keys(a.vals || {}).map(Number);
  if (!keys.length || keys.some(k => !fut.includes(k)) || keys.some(k => !C.HEX_RE.test(String(a.vals[k])))) return 'Bad unlock';
  if (a.base !== baseOf(v, keys)) return 'stale';
  keys.forEach(k => { v.cur[k] = a.vals[k]; });
  v.pre[a.by] = [...(v.pre[a.by] || []), ...keys];
};
R.show = (s, a) => {
  // reveal this hand's key: everyone can then check the two hole cards
  const v = s.v && s.v.stage === 'show' ? s.v : (s.street === 'idle' && s.vlast ? s.vlast : null);
  if (!v || !v.parts.includes(a.by)) return 'Nothing to show';
  if (v.shown[a.by]) return 'Already shown';
  const p = byId(s, a.by);
  if (v === s.v && (!p || !live(p))) return 'Folded hands stay hidden';
  if (!C.HEX_RE.test(String(a.d || ''))) return 'Bad key';
  const L = C.layout(v.parts.length);
  const mine = L.holes.filter(k => C.holeOwner(v.parts, k) === a.by);
  const d = C.fromHex(a.d);
  const cards = mine.map(k => C.decodeCard(C.toHex(C.modpow(C.fromHex(v.holes[k]), d))));
  const others = Object.values(v.shown).flat();
  if (cards.some(c => c < 0) || new Set([...cards, ...v.board, ...others]).size !== cards.length + v.board.length + others.length) return 'Those cards don’t check out';
  v.shown[a.by] = cards;
  if (v === s.vlast) { log(s, `${p ? p.name : 'A player'} shows ${cards.map(C.cardLabel).join(' ')}`); return; }
  trySettle(s);
};
function trySettle(s) {
  const v = s.v; if (!v || s.street !== 'showdown') return;
  const L0 = s.players.filter(live);
  if (L0.some(p => !v.shown[p.id])) return;
  v.names = {};
  const score = {};
  for (const p of L0) {
    const e = C.evaluate([...v.shown[p.id], ...v.board]);
    score[p.id] = e.score; v.names[p.id] = e.name;
    log(s, `${p.name} shows ${v.shown[p.id].map(C.cardLabel).join(' ')}: ${e.name}`);
  }
  for (const pt of s.pots.filter(x => !x.won)) {
    let el = pt.el.filter(id => score[id]);
    if (!el.length) el = L0.map(p => p.id);
    let best = null, w = [];
    for (const id of el) { const c = best ? C.compareScore(score[id], best) : 1; if (c > 0) { best = score[id]; w = [id]; } else if (c === 0) w.push(id); }
    pay(s, pt, w, ` with ${v.names[w[0]].toLowerCase()}`);
  }
  s.last = { ids: s.players.filter(p => p.won > 0).map(p => p.id), amt: s.pots.reduce((x, p) => x + p.amt, 0), hands: v.names };
  finish(s);
}
R.forfeit = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can do that';
  const p = byId(s, a.pid);
  if (!p || !s.v || !live(p) || s.street !== 'showdown') return 'Not now';
  p.folded = true; log(s, `${p.name}’s hand was forfeited (their phone didn’t show it)`);
  if (s.players.filter(live).length === 1) { const w = s.players.find(live); s.pots.filter(x => !x.won).forEach(pt => pay(s, pt, [w.id])); s.last = { ids: [w.id], amt: 0 }; finish(s); return; }
  trySettle(s);
};

R.cancel = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can cancel a hand';
  if (!handActive(s)) return 'No hand to cancel';
  if (s.street === 'showdown') {
    s.pots.filter(p => !p.won).forEach(pt => {
      const share = Math.floor(pt.amt / pt.el.length); let rem = pt.amt - share * pt.el.length;
      pt.el.forEach(id => { byId(s, id).stack += share + (rem-- > 0 ? 1 : 0); });
    });
  } else s.players.forEach(p => { p.stack += p.contrib; });
  s.v = null; finish(s); s.vlast = null;
  s.dseat = s.prevDseat ?? s.dseat; s.hand = Math.max(0, s.hand - 1);
  s.players.forEach(p => { p.inHand = false; p.folded = false; p.allIn = false; });
  log(s, 'Hand cancelled, chips returned');
};

R.end = (s, a) => {
  if (!isHost(s, a)) return 'Only the host can end the game';
  if (handActive(s)) R.cancel(s, a);
  s.status = 'closed'; s.endedAt = a.ts;
  log(s, 'Game over');
};

const vKey = s => s.v ? `${s.v.stage}:${s.v.step}:${s.v.board.length}` : (s.vlast ? 'last' : '');
R.undo = (s, a) => {
  if (!s.undo) return 'Nothing to undo';
  if (!isHost(s, a) && s.undo.by !== a.by) return 'Only the host can undo someone else’s move';
  if (s.undo.vk !== vKey(s)) return 'Can’t undo once new cards are out';
  const back = JSON.parse(s.undo.snap);
  const label = s.undo.label, keepV = s.v, keepVl = s.vlast;
  Object.keys(s).forEach(k => delete s[k]);
  Object.assign(s, back);
  s.v = keepV; s.vlast = keepVl; s.undo = null;
  log(s, `Undo: ${label}`);
};

const UNDO = new Set(['act', 'timeout', 'award', 'deal', 'rebuy', 'adjust', 'leave', 'cancel', 'cfg']);
const KEEP_UNDO = new Set(['sitout', 'sit', 'pause', 'clock', 'shuffle', 'unlock', 'prekey', 'show', 'host']);

export function describe(s, a) {
  const p = a.pid && byId(s, a.pid);
  switch (a.type) {
    case 'act': return `${p?.name} ${a.kind === 'raise' ? (s.cb ? 'raise to ' + a.to : 'bet ' + a.to) : a.kind}`;
    case 'timeout': return `${p?.name}'s timeout`;
    case 'award': return 'paying the pot';
    case 'deal': return 'dealing the hand';
    case 'rebuy': return `${p?.name}'s rebuy`;
    case 'adjust': return `${p?.name}'s chip change`;
    case 'leave': return `${p?.name} leaving`;
    case 'cancel': return 'cancelling the hand';
    case 'cfg': return 'the settings change';
  }
  return a.type;
}

/**
 * Apply an action. Returns the new state, or a string explaining why it was refused.
 * a = {id, type, by, ts, ...}   (a.by has already been checked against the signature)
 */
export function apply(prev, a) {
  const f = Object.prototype.hasOwnProperty.call(R, a.type) ? R[a.type] : null;
  if (!f) return 'Unknown action';
  if (a.type !== 'setup' && (!prev || prev.status !== 'live')) return 'There is no game running';
  if (typeof a.ts !== 'number' || !isFinite(a.ts)) return 'Bad time';
  const s = prev ? clone(prev) : {};
  s.ts = a.ts;
  let err;
  try { err = f(s, a); } catch (e) { return 'Invalid action'; }
  if (typeof err === 'string') return err;
  s.rev = (prev?.rev || 0) + 1;
  s.ts = a.ts;
  s.by = a.by;
  if (a.by === s.host) s.hostSeen = a.ts;
  s.acts = [a.id, ...((a.type === 'setup' ? [] : prev?.acts) || [])].slice(0, 40);
  // every new turn gets a fresh clock
  if (s.turn !== prev?.turn || s.street !== prev?.street || s.hand !== prev?.hand || (s.v?.stage) !== (prev?.v?.stage)) {
    s.turnAt = s.turn ? a.ts : null;
    if (s.clock && (s.clock.pid !== s.turn || s.street !== prev?.street || s.hand !== prev?.hand)) s.clock = null;
  }
  if (UNDO.has(a.type)) s.undo = { label: describe(prev, a), by: a.by, vk: vKey(s), snap: JSON.stringify({ ...prev, undo: null, v: null, vlast: null }) };
  else if (!KEEP_UNDO.has(a.type) || a.type === 'setup') s.undo = a.type === 'setup' ? null : (prev?.undo || null);
  if (s.undo && s.undo.vk !== vKey(s) && !UNDO.has(a.type)) s.undo = null;
  return s;
}

/** Which of two versions of the table wins. */
export function newer(a, b) {
  if (!b) return !!a;
  if (!a) return false;
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (a.ts !== b.ts) return a.ts > b.ts;
  return String(a.by) > String(b.by);
}

/** Who pays whom at the end of the night. */
export function settleUp(rows) {
  const pay = rows.filter(r => r.net < 0).map(r => ({ name: r.name, v: r.net })).sort((a, b) => a.v - b.v);
  const get = rows.filter(r => r.net > 0).map(r => ({ name: r.name, v: r.net })).sort((a, b) => b.v - a.v);
  const out = [];
  let i = 0, j = 0;
  while (i < pay.length && j < get.length) {
    const x = Math.min(-pay[i].v, get[j].v);
    out.push({ from: pay[i].name, to: get[j].name, amt: x });
    pay[i].v += x; get[j].v -= x;
    if (pay[i].v === 0) i++;
    if (get[j].v === 0) j++;
  }
  return out;
}
export function ledger(s) {
  const rows = [
    ...seated(s).map(p => ({ name: p.name, av: p.av, buyin: p.buyin + (p.rb || 0), now: p.stack + p.contrib + (p.rb || 0), here: true })),
    ...(s.left || []).map(l => ({ name: l.name, av: l.av, buyin: l.buyin, now: l.cashout, here: false })),
  ];
  rows.forEach(r => { r.net = r.now - r.buyin; });
  return rows.sort((a, b) => b.net - a.net);
}
