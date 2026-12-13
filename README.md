# Chip Table

Virtual poker chips for real card games. Bring a deck, scan one QR code, and everyone bets with animated chips on their own phone.

- **No accounts, no app, no server of your own.** It's a static website: a folder of files you can host for free.
- **One QR code, every game night.** The first person to scan it is the host and sets the chips and blinds. Everyone else who scans it picks a seat.
- **Real time.** Every bet, pot and payout shows up on every phone within a fraction of a second.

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

1. Someone scans the QR code first, so they're the host. They choose the starting chips, the blinds, whether blinds go up over time, rebuys, and optionally the money per buy-in.
2. Everyone else scans the same code, types a name, picks an avatar and taps an empty seat.
3. Anyone at the table taps **Deal**. The app moves the dealer button, posts the blinds, and tells the dealer what to deal (2 each, burn and flop 3, and so on).
4. When it's your turn, your phone chimes and lights up. Tap chips to build your bet, use Min / ½ Pot / Pot / All in, tap the amount to type it, then hit the big button or **swipe up to throw the chips** in.
5. At showdown, tap the winner's seat (tap two or more to split). Side pots are worked out automatically, and uncalled chips go back.
6. At the end, the menu's **Chip counts & settle up** shows who's up or down and who pays whom, with a "Copy for the group chat" button.

Also built in:
- **Undo**, for both actions and payouts.
- **Rebuys**, including ones requested mid-hand that apply after the hand.
- **Sitting out**, and joining mid-hand (you're dealt in next hand).
- **Host controls**: change blinds, set anyone's chips, move the dealer button, add a player without a phone (anyone can "play for" them), remove players, hand over host, cancel a hand, end the game.
- **Host takeover**: if the host's phone dies, anyone can become host from the menu.
- **Table screen mode**, for a tablet or laptop in the middle of the table.
- **One phone, pass it around**, which works with no internet at all.
- **Comfort features**: sounds, vibration on Android, keeping the screen awake, a "nudge" for slow players, a hand history, and a blind-level clock.

## How it works (no server)

Each table is a channel on free public MQTT message brokers (EMQX, HiveMQ and Mosquitto's public test brokers, all used at once for redundancy). The current table state is stored as a *retained* message, so a phone that scans in gets the table instantly. Whoever acts runs the same rules engine (`engine.js`) and broadcasts the new table. If two phones act at the same moment, the newer version wins and the other phone re-applies its move on top. Every phone also keeps a copy, so if a broker forgets the table, the next phone to connect puts it back.

Things to know:
- The public brokers are free shared services with no guarantee. Anyone who knows your table code could see the chip counts. Don't type anything private into names.
- To use your own broker, add `&broker=wss://your-broker/mqtt` to the link.
- iPhones don't support web vibration. Sound needs the silent switch off.

## Files

`index.html`, `style.css` and `app.js` are the app. `engine.js` holds the poker rules (pure functions). `vendor/` has [mqtt.js](https://github.com/mqttjs/MQTT.js) and [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), both MIT licensed.

`dev/` is optional and only for testing on your computer: `cd dev && npm install && npm start` runs the site with a local broker at http://localhost:8099/?t=TEST&broker=ws://localhost:8099/mqtt. Run `npm run check` to exercise the rules engine.
