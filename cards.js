// Cards, hand evaluation and the math for dealing secret cards without a dealer.
// Pure functions, shared by the engine and the app.

export const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
export const SUITS = ['♠', '♥', '♦', '♣'];
const RANK_NAMES = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];
const PLURAL = r => r === 4 ? 'sixes' : RANK_NAMES[r] + 's';
export const rankOf = c => c % 13;
export const suitOf = c => Math.floor(c / 13);
export const cardLabel = c => RANKS[rankOf(c)] + SUITS[suitOf(c)];
export const isRed = c => suitOf(c) === 1 || suitOf(c) === 2;
export const validCard = c => Number.isInteger(c) && c >= 0 && c < 52;

/**
 * Best five-card hand from 5-7 cards.
 * score: array compared left to right (category first, then tie-breakers).
 */
export function evaluate(cards) {
  const rs = cards.map(rankOf), ss = cards.map(suitOf);
  const cnt = Array(13).fill(0); rs.forEach(r => cnt[r]++);
  const bySuit = [[], [], [], []]; cards.forEach(c => bySuit[suitOf(c)].push(c));
  const straightHigh = rset => {
    // rset: Set of ranks; returns high card of best straight or -1 (wheel counts as 5-high)
    for (let h = 12; h >= 4; h--) {
      let ok = true;
      for (let k = 0; k < 5; k++) if (!rset.has(h - k)) { ok = false; break; }
      if (ok) return h;
    }
    if ([12, 0, 1, 2, 3].every(r => rset.has(r))) return 3;
    return -1;
  };
  const pick = (ranks) => ranks.map(r => cards.find(c => rankOf(c) === r));
  // straight flush
  for (const sc of bySuit) {
    if (sc.length >= 5) {
      const h = straightHigh(new Set(sc.map(rankOf)));
      if (h >= 0) {
        const want = h === 3 ? [3, 2, 1, 0, 12] : [h, h - 1, h - 2, h - 3, h - 4];
        const best = want.map(r => sc.find(c => rankOf(c) === r));
        return { score: [8, h], name: h === 12 ? 'Royal flush' : `Straight flush, ${RANK_NAMES[h]} high`, best };
      }
    }
  }
  const groups = [];
  for (let r = 12; r >= 0; r--) if (cnt[r]) groups.push([cnt[r], r]);
  groups.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const kick = (excl, n) => { const out = []; for (let r = 12; r >= 0 && out.length < n; r--) if (cnt[r] && !excl.includes(r)) out.push(r); return out; };
  if (groups[0][0] === 4) {
    const q = groups[0][1], k = kick([q], 1);
    return { score: [7, q, ...k], name: `Four of a kind, ${PLURAL(q)}`, best: [...cards.filter(c => rankOf(c) === q), ...pick(k)] };
  }
  const trips = groups.filter(g => g[0] === 3).map(g => g[1]);
  const pairs = groups.filter(g => g[0] === 2).map(g => g[1]);
  if (trips.length && (trips.length > 1 || pairs.length)) {
    const t = trips[0], p = trips.length > 1 ? Math.max(trips[1], pairs[0] ?? -1) : pairs[0];
    return { score: [6, t, p], name: `Full house, ${PLURAL(t)} over ${PLURAL(p)}`, best: [...cards.filter(c => rankOf(c) === t).slice(0, 3), ...cards.filter(c => rankOf(c) === p).slice(0, 2)] };
  }
  const fl = bySuit.find(sc => sc.length >= 5);
  if (fl) {
    const top = fl.map(rankOf).sort((a, b) => b - a).slice(0, 5);
    return { score: [5, ...top], name: `Flush, ${RANK_NAMES[top[0]]} high`, best: top.map(r => fl.find(c => rankOf(c) === r)) };
  }
  const sh = straightHigh(new Set(rs));
  if (sh >= 0) {
    const want = sh === 3 ? [3, 2, 1, 0, 12] : [sh, sh - 1, sh - 2, sh - 3, sh - 4];
    return { score: [4, sh], name: `Straight, ${RANK_NAMES[sh]} high`, best: pick(want) };
  }
  if (trips.length) {
    const t = trips[0], k = kick([t], 2);
    return { score: [3, t, ...k], name: `Three of a kind, ${PLURAL(t)}`, best: [...cards.filter(c => rankOf(c) === t), ...pick(k)] };
  }
  if (pairs.length >= 2) {
    const [a, b] = pairs, k = kick([a, b], 1);
    return { score: [2, a, b, ...k], name: `Two pair, ${PLURAL(a)} and ${PLURAL(b)}`, best: [...cards.filter(c => rankOf(c) === a), ...cards.filter(c => rankOf(c) === b), ...pick(k)] };
  }
  if (pairs.length) {
    const a = pairs[0], k = kick([a], 3);
    return { score: [1, a, ...k], name: `Pair of ${PLURAL(a)}`, best: [...cards.filter(c => rankOf(c) === a), ...pick(k)] };
  }
  const k = kick([], 5);
  return { score: [0, ...k], name: `${RANK_NAMES[k[0]][0].toUpperCase() + RANK_NAMES[k[0]].slice(1)} high`, best: pick(k) };
}
export function compareScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -1, y = b[i] ?? -1;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/* ---------------------------------------------------------------------------
   Mental poker (Shamir-Rivest-Adleman commutative encryption).
   Group: the 2048-bit safe prime from RFC 3526 (group 14). Cards are encoded
   as squares, so they live in the prime-order subgroup and encryption leaks
   nothing about them. Each player has a fresh key pair per hand:
     lock(m)   = m^e mod P        (e: short random exponent, fast)
     unlock(c) = c^d mod P        (d = e^-1 mod q)
   Locks commute, so cards can be locked by everyone, shuffled by everyone, and
   unlocked in any order. Nobody sees a card until every other lock is off.
   ------------------------------------------------------------------------- */
export const P = BigInt('0x' +
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF');
export const Q = (P - 1n) / 2n;
export function modpow(b, e, m = P) {
  let r = 1n; b %= m; if (b < 0n) b += m;
  while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; }
  return r;
}
export function modinv(a, m) {
  let [r0, r1] = [((a % m) + m) % m, m], [s0, s1] = [1n, 0n];
  while (r1 !== 0n) { const qt = r0 / r1; [r0, r1] = [r1, r0 - qt * r1]; [s0, s1] = [s1, s0 - qt * s1]; }
  if (r0 !== 1n) throw new Error('not invertible');
  return ((s0 % m) + m) % m;
}
export const toHex = n => n.toString(16);
export const fromHex = h => BigInt('0x' + h);
export const HEX_RE = /^[0-9a-f]{1,520}$/;
/** Card c (0-51) as a group element. */
export const encodeCard = c => BigInt((c + 2) * (c + 2));
const DECODE = new Map(Array.from({ length: 52 }, (_, c) => [encodeCard(c).toString(16), c]));
/** Group element (hex) back to a card, or -1 if it isn't one. */
export const decodeCard = h => DECODE.has(h) ? DECODE.get(h) : -1;
export const DECK = Array.from({ length: 52 }, (_, c) => toHex(encodeCard(c)));

/** Deck positions used in a hand with n players: holes, then burn/flop/burn/turn/burn/river. */
export function layout(n) {
  return { holes: Array.from({ length: 2 * n }, (_, k) => k), flop: [2 * n + 1, 2 * n + 2, 2 * n + 3], turn: [2 * n + 5], river: [2 * n + 7], size: 2 * n + 8 };
}
/** Who owns hole position k: cards go round the table twice, starting left of the dealer. */
export const holeOwner = (parts, k) => parts[k % parts.length];
