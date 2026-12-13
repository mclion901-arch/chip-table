// Security layer: everything that goes over the public relays is encrypted with a key
// derived from the table's secret (only in the QR code / link), and every action is
// signed by the phone that made it.

const te = new TextEncoder(), td = new TextDecoder();
const subtle = globalThis.crypto && globalThis.crypto.subtle;
export const available = !!subtle;

const b64 = buf => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

/** JSON with sorted keys, so every phone hashes and signs exactly the same bytes. */
export function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
export async function sha256(str) { return hex(await subtle.digest('SHA-256', te.encode(str))); }

/** From the table secret: a private channel name and an encryption key. */
export async function roomKeys(secret) {
  const base = await subtle.importKey('raw', te.encode(secret.toUpperCase()), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('chip-table/v2'), iterations: 150000 }, base, 384);
  const u = new Uint8Array(bits);
  const key = await subtle.importKey('raw', u.slice(16, 48), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { topic: hex(u.slice(0, 16)), key };
}
export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return b64(iv) + '.' + b64(ct);
}
export async function open(key, text) {
  const [iv, ct] = String(text).split('.');
  if (!iv || !ct) throw new Error('bad message');
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct));
  return JSON.parse(td.decode(pt));
}

/* ---- this phone's identity ---- */
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIG = { name: 'ECDSA', hash: 'SHA-256' };
export async function identity() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('ct-key') || 'null'); } catch {}
  if (saved && saved.priv && saved.pub) {
    try {
      const priv = await subtle.importKey('jwk', saved.priv, ALG, false, ['sign']);
      return { priv, pub: saved.pub, kid: await keyId(saved.pub) };
    } catch {}
  }
  const kp = await subtle.generateKey(ALG, true, ['sign', 'verify']);
  const priv = await subtle.exportKey('jwk', kp.privateKey);
  const pubJ = await subtle.exportKey('jwk', kp.publicKey);
  const pub = { x: pubJ.x, y: pubJ.y };
  try { localStorage.setItem('ct-key', JSON.stringify({ priv, pub })); } catch {}
  return { priv: await subtle.importKey('jwk', priv, ALG, false, ['sign']), pub, kid: await keyId(pub) };
}
/** Short, stable id for a public key: this is the player id. */
export async function keyId(pub) { return 'k' + (await sha256(pub.x + '.' + pub.y)).slice(0, 20); }
export async function sign(priv, obj) { return b64(await subtle.sign(SIG, priv, te.encode(canon(obj)))); }
const keyCache = new Map();
export async function verify(pub, obj, sig) {
  try {
    if (!pub || typeof pub.x !== 'string' || typeof pub.y !== 'string') return false;
    const ck = pub.x + pub.y;
    let k = keyCache.get(ck);
    if (!k) { k = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y, ext: true }, ALG, false, ['verify']); keyCache.set(ck, k); }
    return await subtle.verify(SIG, k, unb64(sig), te.encode(canon(obj)));
  } catch { return false; }
}

/** A table secret: 16 characters, about 80 bits, shown as four groups. */
export const SECRET_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newSecret() {
  const out = []; const buf = crypto.getRandomValues(new Uint8Array(32));
  for (const b of buf) { if (b < 248) out.push(SECRET_ABC[b % 31]); if (out.length === 16) break; }
  while (out.length < 16) { const b = crypto.getRandomValues(new Uint8Array(1))[0]; if (b < 248) out.push(SECRET_ABC[b % 31]); }
  return out.join('');
}
export const pretty = s => s.replace(/(.{4})(?=.)/g, '$1-');
export const clean = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Unbiased random integer in [0, n). */
export function randInt(n) {
  const lim = Math.floor(0x100000000 / n) * n; const u = new Uint32Array(1);
  do crypto.getRandomValues(u); while (u[0] >= lim);
  return u[0] % n;
}
export function randBig(bytes) { return BigInt('0x' + hex(crypto.getRandomValues(new Uint8Array(bytes)))); }
