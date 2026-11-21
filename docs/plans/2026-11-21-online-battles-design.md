# Online battles: public lobby and player-vs-player over the network

## Goal

Let two players battle each other online, each on their own phone, from a list of players currently online.

## Decisions

| Topic | Choice |
| --- | --- |
| Teams | Each player brings one of their own saved teams (species, moves, held item, nature), scaled to a shared level |
| Server | Small Node WebSocket server (`ws`), second service in `render.yaml` next to the static site |
| Lobby | Public; players appear under their trainer name, no accounts or passwords |
| Cheating | Trust the clients, but validate teams (known species, moves, items) and scale them to the shared level |
| Timeouts | 60 s turn timer; 60 s to reconnect after a drop, then forfeit |
| Rewards | None: online battles do not touch money, XP, achievements or the save |

## Architecture

> **Update (same day, agreed with the user):** sync is by state, not by replaying actions. The active phone sends each
> step it played (battle state + event list) and the final state; the other phone shows the steps and then takes on
> the final state. This removes the shared seed, the state hash and the « désynchronisation » outcome described below.
> Teams are checked on the phones, not on the server. See `2026-11-21-online-battles.md` for the full list of changes.

Lockstep simulation: both phones run the same battle; the server holds the lobby, relays challenges and turns, and
owns the clocks. A server-authoritative battle was rejected (the combat engine is entangled with DOM code) and so was
WebRTC (still needs a server for the lobby, fails on some mobile networks).

- **`server/`**: Node + `ws`, all state in memory (online players, pending challenges, live battles, timers). It
  imports the species / moves / items tables from `src/engine/data/` so validation never drifts from the game.
- **`src/engine/modes/online-battle.js`**: a "remote player" variant of `modes/duel.js`. The local side is driven by
  the UI; the remote side by actions received from the server, applied through the same code paths as the Duel.
- **Determinism**: every random draw on the battle path (terrain, mutators, living-board wind, any shuffle) comes from
  one `mulberry32` seeded by the server. No `Math.random` may remain on that path. Each turn carries a short state hash
  (units' positions, HP, statuses, round) as a desync safety net.
- **`src/screens/online/`**: lobby list, challenge / accept / decline prompts, team picker, waiting states. The battle
  itself reuses the existing battle screen.

## Flow

1. **Lobby.** The « En ligne » screen connects and sends `hello` (trainer name, a player ID created once and kept with
   `writeLS`, game version). The server only lists players on the same version. Statuses: *disponible* / *en combat*.
2. **Challenge.** Pick a saved team, tap a name. The opponent sees « Dresseur X vous défie ! » (Accepter / Refuser,
   expires after 30 s) and picks their team. Both send a compact team description; the server validates it and scales
   it to the shared level (e.g. 50).
3. **Start.** The server sends both phones `start`: both validated teams, the seed, an arena it chose, and who plays
   first (coin flip). Each phone builds the same battle with its own team at the bottom of the board.
4. **Turns.** Duel-style rounds: one player directs all their Pokémon, then passes. Actions (move, move on target,
   wait) are recorded where the engine applies them, not from clicks. Ending the turn sends `turn` (action list + state
   hash); the server forwards it; the other phone replays it with animations and checks the hash.
5. **End.** Both phones decide the winner with the Duel's `duelWinner` logic; the server checks they agree and returns
   both players to the lobby. Disagreement ends the battle as « match nul (désynchronisation) ».

## Disconnects, timers, errors

- **Turn timer**: server-owned, 60 s, countdown bar above the board, red with vibration in the last 10 s. On `timeout`,
  actions already taken stand, the remaining Pokémon wait, and the turn passes. Three timeouts in a row is a forfeit.
- **Dropped connection**: the server pauses the clock; the opponent sees « Adversaire déconnecté… 60 s ». The client
  reconnects with backoff, sends `hello` with the same ID, and receives `start` plus every turn since, which it replays
  quickly without animations. After 60 s without a reconnect, the player who stayed wins by forfeit.
- **Forfeit**: the existing « Forfait » button sends `forfeit`. Closing the tab counts as a disconnect.
- **Server restart / sleep**: in-memory state means a redeploy ends live battles; both phones show « Connexion au
  serveur perdue, combat annulé » and return to the lobby. On Render's free plan the first connection can take ~30 s
  while the server wakes, so the lobby shows « Réveil du serveur… » instead of an error.
- **Input checks**: reject malformed JSON, messages over 16 KB, out-of-order `turn`s and invalid teams; close
  connections sending more than ~20 messages per second. Trainer names are cut to 16 characters and escaped.

## Testing

No test suite exists, so:

- A Node determinism script, written **first**: play a recorded battle twice from the same seed and compare the
  resulting states. This de-risks step 4 before any networking.
- A server script starting the server plus two fake clients: challenge, turns, timeout, reconnect, forfeit.
- A manual check in two browser tabs at 375 px width.

## Out of scope

Accounts, rankings, rewards, spectators, chat, server-side battle simulation.
