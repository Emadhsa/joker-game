# مين الجوكر؟ (Who's the Joker?)

A party game played on phones, in Arabic or English. One person hosts and becomes the judge; everyone else joins with a 4-digit code, a link, or a QR code, and gets a secret card: one King, one Queen, some Jokers, and Citizens. The King and Queen do not know each other. Each night the King may privately ask about one other living player and learns only whether that player is a Joker.

- `server.js`: the game server (Node.js, no database; games live in memory and are cleared after 12 idle hours). Player-facing messages are sent as keys so each phone can show them in its own language.
- `public/index.html`: the whole phone app. Arabic is the default (right to left). A language switcher stores the choice in `localStorage` and updates `lang` / `dir` for English (left to right).
- `install.sh`: sets up or updates the game on the server at game.oliplanner.com
- Demo Mode: from the home screen, a solo player can start a 6-player practice game with bots, pick a role (including Judge), and play through every phase in Arabic or English.
- `tests/game-flow.test.js`: plays two full games with simulated players, then Demo Mode as King and as Judge (`node tests/game-flow.test.js`)

Run locally: `npm install && npm start`, then open http://localhost:3000

Language is per player, not per room: people in the same game can use Arabic or English independently. Shared events (votes, night results, the game log) are stored as structured keys and rendered on each device.
