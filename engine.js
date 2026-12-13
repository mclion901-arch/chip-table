// Chip Table game engine: pure functions, no DOM, no network.
// Every change to the table is an action applied by apply(state, action).
// Every phone runs the same engine, so whoever acts computes the new state and broadcasts it.

export const STREETS = ['preflop', 'flop', 'turn', 'river'];
export const ALL_DENOMS = [1, 5, 25, 100, 500, 1000, 5000, 25000, 100000];
export const AVATARS = ['🦊','🐻','🐼','🦁','🐸','🐵','🐯','🐨','🐙','🦄','🐲','👽','🤠','😎','🤖','👻','🐺','🦉','🐧','🦈'];
const LEVELS = [1, 2, 3, 4, 6, 8, 10, 15, 20, 30, 40, 60, 80, 100, 150, 200, 300, 400];

export const clone = o => JSON.parse(JSON.stringify(o));
export const isBetting = s => !!s && STREETS.includes(s.street);
export const handActive = s => isBetting(s) || (s && s.street === 'showdown');
export const canAct = p => p.inHand && !p.folded && !p.allIn && !p.gone;
export const live = p => p.inHand && !p.folded;
export const byId = (s, id) => s.players.find(p => p.id === id);
export const seated = s => s.players.filter(p => !p.gone);

/** Five tray chips that suit the blinds, smallest first. */
export function denoms(sb, bb) {
  const base = Math.max(1, sb || Math.floor(bb / 2) || 1);
  let i = 0;
  while (i < ALL_DENOMS.length - 1 && ALL_DENOMS[i + 1] <= base) i++;
  return ALL_DENOMS.slice(Math.max(0, Math.min(i, ALL_DENOMS.length - 5)), Math.max(0, Math.min(i, ALL_DENOMS.length - 5)) + 5);
}
/** Split an amount into chips, biggest first, for drawing stacks. */
export function breakdown(n, set = ALL_DENOMS) {
  const out = [];
  for (const d of [...set].sort((a, b) => b - a)) { const k = Math.floor(n / d); if (k) { out.push([d, k]); n -= k * d; } }
  if (n > 0) out.push([1, n]);
  return out;
}
function nice(x) {
  if (x <= 1) return 1;
  const m = 10 ** Math.floor(Math.log10(x));
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  let best = m;
  for (const st of steps) if (Math.abs(st * m - x) < Math.abs(best - x)) best = st * m;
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

export function newPlayer(id, name, av, seat, stack) {
  return { id, name, av, seat, stack, bet: 0, contrib: 0, inHand: false, folded: false, allIn: false, acted: false, out: false, gone: false, buyin: stack, rb: 0, won: 0 };
}

export function defaultCfg() {
  return { name: 'Poker night', start: 1000, sb: 5, bb: 10, levelMins: 0, rebuys: true, seats: 9, cash: 0 };
}

function log(s, m) { s.log = [{ t: s.ts, m }, ...(s.log || [])].slice(0, 80); }

// ---------------- reducers ----------------
const R = {};

R.setup = (s, a) => {
  const cfg = { ...defaultCfg(), ...a.cfg };
  const n = {
    v: 1, gid: a.id, status: 'live', host: a.by, created: a.ts, cfg,
    players: [], left: [], level: 0, levelAt: null, paused: false,
    dseat: -1, nextDealer: null, turn: null, street: 'idle', cb: 0, mr: cfg.bb, hand: 0,
    pots: [], sbId: null, bbId: null, last: null, log: [], undo: null,
  };
  if (a.seat != null) n.players.push(newPlayer(a.by, a.name, a.av, a.seat, cfg.start));
  Object.keys(s).forEach(k => delete s[k]);
  Object.assign(s, n);
  log(s, `${a.name || 'Host'} set up the table: ${cfg.start} chips, blinds ${cfg.sb}/${cfg.bb}`);
};

R.sit = (s, a) => {
  const name = String(a.name || '').trim().slice(0, 14) || 'Player';
  let p = byId(s, a.pid);
  const taken = seated(s).find(q => q.seat === a.seat && q.id !== a.pid);
  if (taken) return 'That seat was just taken. Pick another.';
  if (a.seat < 0 || a.seat >= s.cfg.seats) return 'Pick a seat';
  if (p && !p.gone) {
    if (p.seat !== a.seat && p.inHand && handActive(s)) return 'You can move seats between hands';
    p.name = name; p.av = a.av; p.seat = a.seat;
    s.players.sort((x, y) => x.seat - y.seat);
    return;
  }
  if (seated(s).length >= s.cfg.seats) return 'The table is full';
  if (p && p.gone) s.players = s.players.filter(q => q !== p);
  // Someone who left earlier tonight gets their old chips back
  const back = (s.left || []).findIndex(l => l.id === a.pid);
  const np = newPlayer(a.pid, name, a.av, a.seat, s.cfg.start);
  if (back >= 0) { const l = s.left[back]; np.stack = l.cashout; np.buyin = l.buyin; s.left.splice(back, 1); }
  s.players.push(np);
  s.players.sort((x, y) => x.seat - y.seat);
  log(s, back >= 0 ? `${name} is back with ${np.stack}` : `${name} sits down with ${np.stack}`);
};

function removePlayer(s, p, why) {
  if (handActive(s) && p.inHand) {
    if (!p.folded && isBetting(s)) {
      p.folded = true;
      if (s.turn === p.id) afterAct(s, p);
      else if (s.players.filter(live).length === 1) winByFold(s);
    }
    p.gone = true; // keep their chips in the pot until the hand ends
  } else {
    s.players = s.players.filter(q => q !== p);
  }
  (s.left = s.left || []).push({ id: p.id, name: p.name, av: p.av, buyin: p.buyin, cashout: p.stack });
  if (s.host === p.id) {
    const h = seated(s)[0];
    s.host = h ? h.id : s.host;
  }
  log(s, `${p.name} ${why} with ${p.stack}`);
}
R.leave = (s, a) => {
  const p = byId(s, a.pid); if (!p || p.gone) return 'Not seated';
  if (a.pid !== a.by && s.host !== a.by) return 'Only the host can remove players';
  removePlayer(s, p, a.pid === a.by ? 'left' : 'was removed');
};

R.cfg = (s, a) => {
  if (s.host !== a.by) return 'Only the host can change settings';
  const old = s.cfg, c = { ...old, ...a.cfg };
  c.seats = Math.max(Math.min(10, c.seats | 0), Math.max(2, ...seated(s).map(p => p.seat + 1)));
  c.bb = Math.max(1, c.bb | 0); c.sb = Math.max(0, Math.min(c.bb, c.sb | 0)); c.start = Math.max(1, c.start | 0);
  s.cfg = c;
  if (c.sb !== old.sb || c.bb !== old.bb) { s.level = 0; s.levelAt = null; }
  if (c.levelMins !== old.levelMins) s.levelAt = null;
  log(s, `Settings updated: blinds ${c.sb}/${c.bb}${c.levelMins ? `, up every ${c.levelMins} min` : ''}`);
};

R.host = (s, a) => {
  if (s.host !== a.by && !a.claim) return 'Only the host can do that';
  const p = byId(s, a.pid); if (!p) return 'No such player';
  s.host = p.id; log(s, `${p.name} is now the host`);
};

R.sitout = (s, a) => {
  const p = byId(s, a.pid); if (!p) return;
  p.out = !!a.out; log(s, `${p.name} ${p.out ? 'sits out' : 'is back in'}`);
};

R.rebuy = (s, a) => {
  const p = byId(s, a.pid); if (!p) return 'Not seated';
  const isHost = s.host === a.by;
  if (!s.cfg.rebuys && !isHost) return 'The host has turned rebuys off';
  const amt = Math.max(1, (a.amt | 0) || s.cfg.start);
  if (handActive(s) && p.inHand && !p.folded) { p.rb += amt; log(s, `${p.name} rebuys ${amt} (after this hand)`); return; }
  p.stack += amt; p.buyin += amt; log(s, `${p.name} rebuys ${amt}`);
};

R.adjust = (s, a) => {
  if (s.host !== a.by) return 'Only the host can do that';
  const p = byId(s, a.pid); if (!p) return;
  if (handActive(s) && p.inHand && !p.folded) return 'Wait until the hand is over';
  const v = Math.max(0, a.stack | 0); log(s, `Host set ${p.name}'s chips from ${p.stack} to ${v}`); p.stack = v;
};

R.dealer = (s, a) => {
  if (s.host !== a.by) return 'Only the host can move the button';
  const p = byId(s, a.pid); if (!p) return;
  s.nextDealer = p.id; log(s, `${p.name} will deal next`);
};

R.pause = (s, a) => {
  if (s.host !== a.by) return 'Only the host can do that';
  if (!s.cfg.levelMins) return;
  if (a.on && !s.paused) { s.paused = a.ts; log(s, 'Blind clock paused'); }
  else if (!a.on && s.paused) { if (s.levelAt) s.levelAt += a.ts - s.paused; s.paused = false; log(s, 'Blind clock running'); }
};

function post(p, amt) {
  const a = Math.max(0, Math.min(amt, p.stack));
  p.stack -= a; p.bet += a; p.contrib += a;
  if (p.stack === 0) p.allIn = true;
  return a;
}

R.deal = (s, a) => {
  if (handActive(s)) return 'A hand is already going';
  // tidy up after the last hand
  s.players = s.players.filter(p => !p.gone);
  s.players.forEach(p => { if (p.rb) { p.stack += p.rb; p.buyin += p.rb; p.rb = 0; } });
  // blind clock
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
  s.hand++; s.street = 'preflop'; s.pots = []; s.last = null; s.runout = false;
  s.cb = Math.max(sbP.bet, bbP.bet); s.mr = b.bb;
  const first = nextFrom(s, bbP.seat, canAct);
  s.turn = first ? first.id : null;
  log(s, `Hand ${s.hand}: ${dealer.name} deals. Blinds ${sbP.name} ${sbP.bet}, ${bbP.name} ${bbP.bet}`);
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
  s.street = 'idle'; s.turn = null; s.pots = []; s.cb = 0;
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
  if (A.length <= 1 || i === 3) {
    s.runout = i < 3;
    return showdown(s);
  }
  s.street = STREETS[i + 1];
  const n = nextFrom(s, s.dseat, canAct);
  s.turn = n.id;
  log(s, `${s.street[0].toUpperCase() + s.street.slice(1)}`);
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
  if (pots.every(p => p.won)) { s.last = { ids: [], amt: 0 }; finish(s); }
}

R.act = (s, a) => {
  if (!isBetting(s)) return 'No betting right now';
  if (s.turn !== a.pid) return 'It is not that player’s turn';
  const p = byId(s, a.pid);
  if (!p || !canAct(p)) return 'That player cannot act';
  const owe = s.cb - p.bet;
  const max = p.bet + p.stack;
  if (a.kind === 'fold') { p.folded = true; log(s, `${p.name} folds`); }
  else if (a.kind === 'check') { if (owe > 0) return `You need to call ${Math.min(owe, p.stack)}`; log(s, `${p.name} checks`); }
  else if (a.kind === 'call') {
    if (owe <= 0) { log(s, `${p.name} checks`); }
    else { const x = post(p, owe); log(s, `${p.name} calls ${x}${p.allIn ? ' and is all in' : ''}`); }
  } else if (a.kind === 'raise') {
    const to = Math.min(a.to | 0, max);
    if (to <= s.cb) return 'That is not a raise';
    const inc = to - s.cb;
    if (inc < s.mr && to < max) return `The smallest ${s.cb ? 'raise is to' : 'bet is'} ${s.cb + s.mr}`;
    const wasBet = s.cb === 0;
    post(p, to - p.bet);
    if (inc >= s.mr) { s.mr = inc; s.players.forEach(q => { if (q !== p) q.acted = false; }); }
    s.cb = to;
    log(s, `${p.name} ${wasBet ? 'bets' : 'raises to'} ${to}${p.allIn ? ' (all in)' : ''}`);
  } else return 'Unknown action';
  p.acted = true;
  s.lastAct = { pid: p.id, kind: a.kind, amt: p.bet };
  afterAct(s, p);
};

R.award = (s, a) => {
  if (s.street !== 'showdown') return 'Nothing to award';
  const pt = s.pots[a.pot]; if (!pt || pt.won) return 'That pot is already paid';
  const w = [...new Set(a.winners)].filter(id => pt.el.includes(id));
  if (!w.length) return 'Pick who won';
  w.sort((x, y) => ((byId(s, x).seat - s.dseat - 1 + 100) % 100) - ((byId(s, y).seat - s.dseat - 1 + 100) % 100));
  const share = Math.floor(pt.amt / w.length); let rem = pt.amt - share * w.length;
  w.forEach(id => { const p = byId(s, id); const g = share + (rem > 0 ? 1 : 0); if (rem > 0) rem--; p.stack += g; p.won += g; });
  pt.won = true;
  const names = w.map(id => byId(s, id).name);
  log(s, w.length > 1 ? `${names.join(' & ')} split ${pt.amt}` : `${names[0]} wins ${pt.amt}`);
  if (s.pots.every(p => p.won)) {
    const ids = s.players.filter(p => p.won > 0).map(p => p.id);
    s.last = { ids, amt: s.pots.reduce((x, p) => x + p.amt, 0) };
    finish(s);
  }
};

R.cancel = (s, a) => {
  if (s.host !== a.by) return 'Only the host can cancel a hand';
  if (!handActive(s)) return 'No hand to cancel';
  if (s.street === 'showdown') {
    // pots were already formed: hand them back in proportion is messy, so pay each pot back to its eligible players evenly
    s.pots.filter(p => !p.won).forEach(pt => {
      const share = Math.floor(pt.amt / pt.el.length); let rem = pt.amt - share * pt.el.length;
      pt.el.forEach(id => { byId(s, id).stack += share + (rem-- > 0 ? 1 : 0); });
    });
  } else {
    s.players.forEach(p => { p.stack += p.contrib; });
  }
  finish(s);
  s.dseat = s.prevDseat ?? s.dseat; s.hand = Math.max(0, s.hand - 1);
  s.players.forEach(p => { p.inHand = false; p.folded = false; p.allIn = false; });
  log(s, 'Hand cancelled, chips returned');
};

R.end = (s, a) => {
  if (s.host !== a.by) return 'Only the host can end the game';
  if (handActive(s)) R.cancel(s, a);
  s.status = 'closed'; s.endedAt = a.ts;
  log(s, 'Game over');
};

R.undo = (s, a) => {
  if (!s.undo) return 'Nothing to undo';
  const back = JSON.parse(s.undo.snap);
  const label = s.undo.label;
  Object.keys(s).forEach(k => delete s[k]);
  Object.assign(s, back);
  s.undo = null;
  log(s, `Undo: ${label}`);
};

const UNDO = new Set(['act', 'award', 'deal', 'rebuy', 'adjust', 'leave', 'cancel', 'cfg']);

export function describe(s, a) {
  const p = a.pid && byId(s, a.pid);
  switch (a.type) {
    case 'act': return `${p?.name} ${a.kind === 'raise' ? (s.cb ? 'raise to ' + a.to : 'bet ' + a.to) : a.kind}`;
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
 * a = {id, type, by, ts, ...}
 */
export function apply(prev, a) {
  const f = R[a.type];
  if (!f) return 'Unknown action';
  if (a.type !== 'setup' && (!prev || prev.status !== 'live')) return 'There is no game running';
  const s = prev ? clone(prev) : {};
  s.ts = a.ts;
  const err = f(s, a);
  if (typeof err === 'string') return err;
  s.rev = (prev?.rev || 0) + 1;
  s.ts = a.ts;
  s.by = a.by;
  s.acts = [a.id, ...((a.type === 'setup' ? [] : prev?.acts) || [])].slice(0, 40);
  if (UNDO.has(a.type)) s.undo = { label: describe(prev, a), snap: JSON.stringify({ ...prev, undo: null }) };
  else if (a.type !== 'undo' && a.type !== 'sitout' && a.type !== 'sit' && a.type !== 'pause') s.undo = prev?.undo || null;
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

/** Who pays whom at the end of the night (in chips). */
export function settleUp(rows) {
  const debt = rows.map(r => ({ name: r.name, v: r.net })).filter(r => r.v !== 0);
  const pay = debt.filter(r => r.v < 0).sort((a, b) => a.v - b.v);
  const get = debt.filter(r => r.v > 0).sort((a, b) => b.v - a.v);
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
