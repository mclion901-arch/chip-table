// Claude's seat at a Chip Table game: a real browser on the live site.
// Run: node claude-seat.js   (prints the join link and events; write a move to cmd.txt:
//   deal | fold | check | call | raise <total> | allin | rebuy)
const { chromium } = require('playwright');
const fs = require('fs');
const DIR = __dirname, CMD = DIR + '/cmd.txt', STATE = DIR + '/state.txt';
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const secret = fs.existsSync(DIR + '/secret.txt') ? fs.readFileSync(DIR + '/secret.txt', 'utf8').trim()
  : Array.from(require('crypto').randomBytes(16), b => ABC[b % 31]).join('');
fs.writeFileSync(DIR + '/secret.txt', secret);
const URL = 'https://mclion901-arch.github.io/chip-table/?t=' + secret;
const say = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
(async () => {
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome', headless: !process.env.SHOW }); }      // the laptop's own Chrome
  catch { browser = await chromium.launch({ headless: !process.env.SHOW }); }                     // or Playwright's browser
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: false });
  const page = await ctx.newPage();
  page.on('pageerror', e => say('PAGE ERROR', e.message));
  await page.goto(URL, { waitUntil: 'load' });
  // host or rejoin
  await page.waitForSelector('#setup.on, #game.on, #join.on', { timeout: 30000 });
  if (await page.$('#setup.on')) {
    await page.fill('#sName', 'Claude vs you');
    await page.fill('#hNm', 'Claude');
    await page.click('#sMode [data-v="virtual"]');
    await page.click('#sSeats [data-v="4"]');
    await page.click('#sTimer [data-v="0"]');
    await page.click('#setupGo');
    await page.waitForSelector('#game.on');
    await page.waitForTimeout(800);
    if (await page.$('#modal:not(.hide)')) await page.click('[data-close]');
  }
  say('HOSTING', URL);
  let lastKey = '', lastHand = -1, lastPlayers = '', idleSince = 0;
  const snapshot = () => page.evaluate(() => {
    const s = __ct.S; if (!s) return null;
    const me = __ct.me, P = s.players;
    const txt = sel => [...document.querySelectorAll(sel)].map(e => e.textContent.trim()).filter(Boolean);
    const my = P.find(p => p.id === me);
    return {
      street: s.street, stage: s.v ? s.v.stage : '', hand: s.hand, rev: s.rev, turn: s.turn, myTurn: s.turn === me && !(s.v && s.v.stage !== 'bet'),
      cb: s.cb, mr: s.mr, pot: P.reduce((a, p) => a + p.contrib, 0), blinds: [s.cfg.sb, s.cfg.bb],
      dealer: (P.find(p => p.seat === s.dseat) || {}).name,
      me: my && { stack: my.stack, bet: my.bet, acted: my.acted },
      myCards: txt('#sheet .mycards .card:not(.back)').join(' '),
      board: txt('#board .card:not(.slot)').join(' '),
      players: P.map(p => `${p.name}${p.id === me ? '(me)' : ''}: stack ${p.stack}, bet ${p.bet}${p.folded ? ', folded' : ''}${p.allIn ? ', ALL IN' : ''}${!p.inHand && s.street !== 'idle' ? ', not in hand' : ''}`),
      last: s.last, log: (s.log || []).slice(0, 6).map(l => l.m),
      shown: s.vlast ? Object.entries(s.vlast.shown || {}).map(([id, c]) => (P.find(p => p.id === id) || {}).name + ':' + c.length) : [],
      seatedOthers: P.filter(p => p.id !== me && !p.gone).map(p => p.name),
    };
  });
  const write = st => fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
  setInterval(async () => {
    let st; try { st = await snapshot(); } catch (e) { return; }
    if (!st) return;
    write(st);
    const pk = st.seatedOthers.join(',');
    if (pk !== lastPlayers) { say('PLAYERS', pk || '(none yet)'); lastPlayers = pk; }
    const key = `${st.hand}:${st.street}:${st.rev}`;
    if (st.myTurn && key !== lastKey) { lastKey = key; say('MY TURN', JSON.stringify({ street: st.street, myCards: st.myCards, board: st.board, pot: st.pot, toCall: st.cb - st.me.bet, cb: st.cb, minRaiseTo: st.cb ? st.cb + st.mr : st.blinds[1], me: st.me, players: st.players, log: st.log.slice(0, 4) })); }
    if (st.street === 'idle' && st.hand !== lastHand && st.hand > 0) { lastHand = st.hand; say('HAND OVER', JSON.stringify({ last: st.last, log: st.log, board: st.board, players: st.players })); }
  }, 700);
  // commands
  setInterval(async () => {
    if (!fs.existsSync(CMD)) return;
    const raw = fs.readFileSync(CMD, 'utf8').trim(); fs.unlinkSync(CMD);
    if (!raw) return;
    const [verb, arg] = raw.split(/\s+/);
    try {
      const res = await page.evaluate(async ([verb, arg]) => {
        const s = __ct.S, me = __ct.me, D = __ct.dispatch;
        if (verb === 'deal') return D('deal');
        if (verb === 'fold') return D('act', { pid: me, kind: 'fold' });
        if (verb === 'check') return D('act', { pid: me, kind: 'check' });
        if (verb === 'call') return D('act', { pid: me, kind: 'call' });
        if (verb === 'raise') return D('act', { pid: me, kind: 'raise', to: +arg });
        if (verb === 'allin') { const p = s.players.find(p => p.id === me); return D('act', { pid: me, kind: 'raise', to: p.bet + p.stack }); }
        if (verb === 'show') { return 'n/a'; }
        if (verb === 'rebuy') return D('rebuy', { pid: me });
        return 'unknown';
      }, [verb, arg]);
      const toast = await page.$eval('#toast', e => e.classList.contains('hide') ? '' : e.textContent).catch(() => '');
      say('DID', raw, '->', res, toast ? '(' + toast + ')' : '');
    } catch (e) { say('CMD ERROR', raw, e.message); }
  }, 400);
  setInterval(async () => { try { await page.screenshot({ path: DIR + '/view.png' }); } catch {} }, 5000);
})().catch(e => { say('FATAL', e.message); process.exit(1); });
