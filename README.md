# Chip Table

Virtual poker chips for real card games. Bring a deck, scan one QR code, and everyone bets with animated chips on their own phone.

- **No accounts, no app, no server of your own.** It's a static website: a folder of files you can host for free.
- **One QR code, every game night.** The first person to scan it is the host and sets the chips and blinds. Everyone else who scans it picks a seat.
- **Real time.** Every bet, pot and payout shows up on every phone within a fraction of a second.
- **Real cards or virtual cards.** Play with a deck on the table, or let the app deal, with each phone seeing only its own cards.

## Put it online (one time, about 5 minutes, free)

Any static host works. The easiest:

**GitHub Pages**
1. Create a new public repository on github.com, for example `chip-table`.
2. Upload everything in this folder (Add file, then Upload files). You can leave out the `dev` folder.
3. Open Settings, then Pages. Under "Branch" pick `main` and `/ (root)`, then Save.
4. After a minute your site is at `https://YOUR-NAME.github.io/chip-table/`.

**Netlify / Cloudflare Pages**: drag this folder onto their "deploy a site" page.

Then open the site, tap **Make my table's QR code**, and save the image. That QR code is your table, permanently.

## How a game night works

1. Someone scans the QR code first, so they're the host. They choose:
   - **Cards:** a real deck on the table, or **the app deals** virtual cards.
   - **Chips and blinds:** starting chips, blinds, and whether blinds go up over time.
   - **Table:** seats (3 to 8), an optional turn timer, rebuys, and money per buy-in.
2. Everyone else scans the same code. They see exactly what they're sitting down with (chips, blinds, timer, rebuys), then type a name, pick a chip colour and tap a seat.
3. Anyone at the table taps **Deal**. The dealer button moves and the blinds are posted.
   - **Real deck:** the app tells the dealer what to deal.
   - **Virtual cards:** the phones shuffle and deal between themselves.
4. On your turn, tap chips from the rack to build your bet. You can also use Min / ½ pot / Pot / All in, or tap the amount to type it. Then press the big button or swipe up.
5. **Showdown:**
   - **Real deck:** tap the winner (two or more to split).
   - **Virtual cards:** hands are revealed and judged automatically.
   - **Either way:** side pots, odd chips and uncalled bets follow standard rules.

Also built in:
- **Turn timer:** when time runs out, the player checks if they can, otherwise folds. The host can put any slow player on a 30-second clock.
- **Hand rankings:** a cheat sheet for new players. In virtual mode it also tells you what you're holding.
- **Undo, rebuys, sitting out, joining mid-hand,** and a ledger with settle-up.
- **Host takeover** after the host has been away for 3 minutes.
- **Table screen mode,** for a tablet or laptop in the middle of the table.
- **One phone, passed around.**

### Rules

No-limit Texas Hold'em:
- **Blinds and order:** heads-up the dealer posts the small blind and acts first before the flop, and later streets start left of the button.
- **Raises:** the minimum raise is the size of the last full raise. An all-in for less than a full raise does not reopen betting: players who already acted can only call or fold.
- **Pots:** side pots are built from each player's total contribution, uncalled chips are returned, and odd chips go to the first winner left of the button.
- **Hand judging (virtual mode):** a 7-card evaluator, checked against 20,000 random hands.

## Security

There is no server, so every phone checks every other phone:

- **The table code is a key.** The QR code carries a 16-character secret (about 80 bits). From it each phone derives the channel name (a one-way hash) and an AES-256-GCM key. Everything on the public relays is encrypted, so people listening there see neither names nor chips.
- **Every move is signed.** Each phone makes its own ECDSA P-256 key, and your player id is a hash of that key. Every change to the table carries the signed action that caused it, and every phone re-runs the rules on it before accepting it. You can't act for someone else, give yourself chips, or do host-only things. Updates that break the rules are thrown away, and the honest phones put the real table back.
- **Hole cards stay secret, even from the host.** Virtual cards use "mental poker" (the SRA commutative-encryption protocol, 2048-bit group, a fresh key per player per hand):
  - Every phone locks the deck with its own key and shuffles it.
  - To deal you a card, the others remove their locks, and only your phone can remove the last one.
  - At showdown each phone reveals its key for that hand, so everyone can check the cards are real.
  - If a phone sends bad card data, the hand stops and the host can cancel it, returning everyone's chips.
  - A player who folds unlocks the rest of the board straight away, so their phone isn't needed for the rest of the hand.
- **The page itself** runs under a strict Content Security Policy, escapes everything players type, and loads no third-party scripts.

Limits to know:
- Anyone with the table code can join, so keep it to your group.
- The host can change chip counts by design, and it shows in the hand history.
- The public relays are free services with no guarantees.
- In virtual mode every player's phone needs to stay open while a hand is being dealt.

## Files

`index.html`, `style.css` and `app.js` are the app. `engine.js` holds the poker rules, `cards.js` the hand evaluator and the card-dealing math, `secure.js` the encryption and signing. `vendor/` has [mqtt.js](https://github.com/mqttjs/MQTT.js) and [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), both MIT licensed.

`dev/` is optional and only for testing on your computer: `cd dev && npm install && npm start` runs the site with a local broker at http://localhost:8099/?t=TEST&broker=ws://localhost:8099/mqtt. Run `node engine-check.mjs`, `node cards-check.mjs` and `node virtual-check.mjs` to exercise the rules, the evaluator and full virtual-card hands.
