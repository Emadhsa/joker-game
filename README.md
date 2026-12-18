# مين الجوكر؟ (Who's the Joker?)

An Arabic party game played on phones. One person hosts and becomes the judge; everyone else joins with a 4-digit code, a link, or a QR code, and gets a secret card: one King, one Queen, some Jokers, and Citizens.

- `server.js`: the game server (Node.js, no database; games live in memory and are cleared after 12 idle hours)
- `public/index.html`: the whole phone app (Arabic, right to left)
- `install.sh`: sets up or updates the game on the server at game.oliplanner.com
- `tests/game-flow.test.js`: plays two full games with simulated players (`node tests/game-flow.test.js`)

Run locally: `npm install && npm start`, then open http://localhost:3000
