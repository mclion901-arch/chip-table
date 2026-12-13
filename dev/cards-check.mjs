import * as C from '../cards.js';
const p = s => s.split(' ').map(t => { const r = C.RANKS.indexOf(t.slice(0, -1)); const su = 'shdc'.indexOf(t.slice(-1)); return su * 13 + r; });
const cases = [
 ['As Ks Qs Js 10s 2d 3c','Royal flush'],['9h 8h 7h 6h 5h Ah Kd','Straight flush, nine high'],
 ['Ah 2h 3h 4h 5h Kd Kc','Straight flush, five high'],['Qs Qh Qd Qc 7s 7h 2c','Four of a kind, queens'],
 ['Ks Kh Kd 4c 4s 2h 3d','Full house, kings over fours'],['Ks Kh Kd 4c 4s 4h 3d','Full house, kings over fours'],
 ['Ad Jd 8d 6d 2d Ks Kc','Flush, ace high'],['10s 9h 8d 7c 6s 2h 2d','Straight, ten high'],
 ['As 2d 3c 4h 5s Kd Qd','Straight, five high'],['7s 7h 7d Kc 2s 4h 9d','Three of a kind, sevens'],
 ['Js Jh 5d 5c As 3h 2d','Two pair, jacks and fives'],['Js Jh 5d 5c 3s 3h Ad','Two pair, jacks and fives'],
 ['9s 9h Ad 8c 3s 4h 6d','Pair of nines'],['As Qh 8d 5c 2s 4h 7d','Ace high']];
let bad=0; for (const [h, want] of cases) { const r = C.evaluate(p(h)); if (r.name !== want || r.best.length!==5 || r.best.some(x=>x===undefined)) { bad++; console.log('FAIL', h, r.name, r.best); } }
const cmp=(a,b)=>C.compareScore(C.evaluate(p(a)).score,C.evaluate(p(b)).score);
const ord=[['As Ks Qs Js 10s 2d 3c','9h 8h 7h 6h 5h Ah Kd',1],['Js Jh 5d 5c As 3h 2d','Js Jh 5d 5c Ks 3h 2d',1],['Js Jh 5d 5c 3s 3h Ad','Jd Jc 5h 5s 3d 3c Ah',0],
['As 2d 3c 4h 5s Kd Qd','2s 3d 4c 5h 6s Kd Qd',-1],['Ks Kh Kd 4c 4s 4h 3d','Ks Kh Kd 5c 5s 2h 3d',-1],['Ad Jd 8d 6d 2d','Ad Jd 8d 6d 3d',-1]];
for(const [a,b,w] of ord){ if(cmp(a,b)!==w){bad++;console.log('ORD FAIL',a,b,cmp(a,b))} }
// SRA round trip with 3 players
const keys=[0,1,2].map(()=>{let e; do{ e=BigInt('0x'+[...crypto.getRandomValues(new Uint8Array(32))].map(b=>b.toString(16).padStart(2,'0')).join(''))|1n }while(e>=C.Q); return {e,d:C.modinv(e,C.Q)}});
let deck=C.DECK.map(C.fromHex); for(const k of keys) deck=deck.map(m=>C.modpow(m,k.e)).reverse();
let c=deck[5]; for(const k of [keys[2],keys[0],keys[1]]) c=C.modpow(c,k.d);
console.log('round trip card', C.decodeCard(C.toHex(c)), 'expect', 51-5, 'failures', bad);
// random fuzz against brute force 5-card comparison sanity: categories monotonic
// fuzz: 7-card result must equal the best of all 21 five-card subsets
let fz=0; for(let t=0;t<20000;t++){ const d=[...Array(52).keys()].sort(()=>Math.random()-.5).slice(0,7);
  let best=null; for(let i=0;i<7;i++)for(let j=i+1;j<7;j++){ const five=d.filter((_,k)=>k!==i&&k!==j); const s=C.evaluate(five).score; if(!best||C.compareScore(s,best)>0) best=s; }
  const s7=C.evaluate(d); if(C.compareScore(s7.score,best)!==0 || C.compareScore(C.evaluate(s7.best).score, s7.score)!==0){ fz++; if(fz<4) console.log('FUZZ FAIL', d.map(C.cardLabel).join(' '), s7.name, s7.score, best); } }
console.log('fuzz failures', fz);
