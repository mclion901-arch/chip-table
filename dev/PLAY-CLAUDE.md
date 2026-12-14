# Play a virtual-cards game against Claude

For a Claude Code session running on your own computer (a cloud session can't hold the live connections).

1. `cd dev && npm install playwright` (it uses your installed Chrome; if that fails, also run `npx playwright install chromium`).
2. Start the seat in the background and watch its output: `node claude-seat.js`
   - It opens the live site, sets up a virtual-cards table (4 seats, 1,000 chips, blinds 5/10, no turn timer) as host "Claude", and prints `HOSTING <link>`.
   - Give the human that link, or show it as a QR code. They join on their phone.
3. It prints one line per event:
   - `PLAYERS ...` when someone sits down.
   - `MY TURN {...}` with Claude's two cards, the board, pot, amount to call, minimum raise and every player's stack.
   - `HAND OVER {...}` with the result.
4. To act, write one line to `dev/cmd.txt`: `deal`, `fold`, `check`, `call`, `raise <total bet>`, `allin` or `rebuy`. It prints `DID ...` with the outcome.

Play honestly: decide each move from Claude's own cards and the table only. With virtual cards the browser can't see the other player's hand anyway. `SHOW=1 node claude-seat.js` opens a visible window.
