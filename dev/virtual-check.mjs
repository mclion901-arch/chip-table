// Simulates phones playing virtual-card hands: every phone holds its own keys.
import * as E from '../engine.js';
import * as C from '../cards.js';
let ts = 1e6, n = 0, s = null;
const A = (type, by, o = {}) => ({ id: 'a' + (++n), type, by, ts: ++ts, ...o });
const go = a => { const r = E.apply(s, a); if (typeof r === 'string') { throw new Error(a.type + ': ' + r); } s = r; };
const rnd = b => BigInt('0x' + [...crypto.getRandomValues(new Uint8Array(b))].map(x => x.toString(16).padStart(2, '0')).join(''));
const keys = {}; // pid -> {e,d} for the current hand
function newKeys(pid) { let e; do e = rnd(32) | 1n; while (e >= C.Q); keys[pid] = { e, d: C.modinv(e, C.Q) }; }
function shuffle(arr) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }
// a phone's automatic duties
function drive(cheat = {}) {
  for (let guard = 0; guard < 200; guard++) {
    const v = s.v; if (!v) return;
    if (v.stage === 'shuffle') { const pid = v.parts[v.step]; const input = v.step === 0 ? C.DECK : v.deck; go(A('shuffle', pid, { deck: shuffle(input.map(h => C.toHex(C.modpow(C.fromHex(h), keys[pid].e)))) })); continue; }
    if (['holes', 'flop', 'turn', 'river'].includes(v.stage)) {
      const pid = v.parts[v.step]; const need = E.needs(s, pid);
      const vals = {}; need.forEach(k => vals[k] = cheat[pid] ? 'abc' : C.toHex(C.modpow(C.fromHex(v.cur[k]), keys[pid].d)));
      go(A('unlock', pid, { vals, base: E.baseOf(v, need) })); continue;
    }
    if (v.stage === 'show') { const pid = s.players.find(p => E.live(p) && !v.shown[p.id]).id; go(A('show', pid, { d: C.toHex(keys[pid].d) })); continue; }
    return;
  }
}
const myCards = pid => { const L = C.layout(s.v.parts.length); return L.holes.filter(k => C.holeOwner(s.v.parts, k) === pid).map(k => C.decodeCard(C.toHex(C.modpow(C.fromHex(s.v.holes[k]), keys[pid].d)))); };
const st = () => console.log(s.street, s.v?.stage, 'turn', s.turn, s.players.map(p => `${p.name}:${p.stack}/${p.bet}${p.folded ? 'F' : ''}${p.allIn ? 'A' : ''}`).join(' '), 'board', (s.v?.board || s.vlast?.board || []).map(C.cardLabel).join(' '));

go(A('setup', 'h', { cfg: { start: 1000, sb: 5, bb: 10, mode: 'virtual' }, name: 'Host', av: 'red', seat: 0 }));
go(A('sit', 'b', { pid: 'b', name: 'Bo', av: 'blue', seat: 2 }));
go(A('sit', 'c', { pid: 'c', name: 'Cy', av: 'green', seat: 4 }));
console.log('guest blocked:', E.apply(s, A('sit', 'h', { pid: 'g_x', name: 'G', av: 'pink', seat: 1 })));
let t0 = performance.now();
['h', 'b', 'c'].forEach(newKeys); go(A('deal', 'h')); drive();
console.log('dealt in', Math.round(performance.now() - t0), 'ms'); st();
const hands = Object.fromEntries(['h', 'b', 'c'].map(p => [p, myCards(p)]));
console.log('holes', Object.entries(hands).map(([p, c]) => p + ':' + c.map(C.cardLabel).join(' ')).join('  '));
const all = Object.values(hands).flat(); console.log('distinct holes', new Set(all).size === 6);
console.log('bet before cards blocked?', E.apply({ ...s, v: { ...s.v, stage: 'shuffle' } }, A('act', s.turn, { pid: s.turn, kind: 'call' })));
// preflop: everyone calls / checks
const act = (kind, to) => go(A('act', s.turn, { pid: s.turn, kind, to }));
act('call'); act('call'); act('check'); drive(); st();
act('check'); act('raise', 50); act('fold'); drive(); st();   // c folds on the flop
console.log('folded player can prekey future cards:', E.futurePositions(s, s.players.find(p => p.folded).id));
act('call'); drive(); st();
act('check'); act('check'); drive(); st();
act('check'); act('check'); drive(); st();
console.log('result', s.last, s.vlast && Object.entries(s.vlast.shown).map(([p, c]) => p + ':' + c.map(C.cardLabel).join(' ')));
// verify winner by independent evaluation
const board = s.vlast.board; const sc = id => C.evaluate([...hands[id], ...board]);
console.log('independent:', ['h', 'b'].map(id => id + ' ' + sc(id).name).join(' | '));
// hand 2: all-in preflop run-out with side pot
['h', 'b', 'c'].forEach(newKeys);
go(A('adjust', 'h', { pid: 'c', stack: 100 }));
go(A('deal', 'h')); drive(); st();
act('raise', 2000); act('call'); act('call'); drive(); st();
console.log('pots/last', JSON.stringify(s.last), s.log.slice(0, 6).map(l => l.m).reverse());
// hand 3: a cheating phone sends garbage during the flop unlock
['h', 'b', 'c'].forEach(newKeys);
for (const p of s.players) if (p.stack === 0) go(A('rebuy', p.id, { pid: p.id }));
go(A('deal', 'h')); drive();
act('call'); act('call'); act('check');
try { drive({ [s.v.parts[0]]: true }); } catch (e) { console.log('garbage rejected:', e.message); }
console.log('stage', s.v.stage, '-> host cancels:'); go(A('cancel', 'h')); st();
