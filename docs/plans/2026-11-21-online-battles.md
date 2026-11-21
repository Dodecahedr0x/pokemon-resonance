# Online Battles Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Two players on two phones battle each other online, starting from a public list of online players in
Camp › « En ligne ».

**Architecture:** A small in-memory Node WebSocket server (`server/`) keeps the lobby, relays challenges and turns, and
owns the turn and reconnect clocks. Each phone runs the existing local Duel engine (`modes/duel.js`, scenario
`duel433`) with the player's own team. At the end of a turn the active phone sends every step it played (battle state +
event list, captured where `playEvent` runs) and the final battle state. The other phone shows each step and then takes
on the final state, so the two phones can never drift apart. Design: `docs/plans/2026-11-21-online-battles-design.md`.

**Tech Stack:** React 19 + Vite 6 (client), Node 22 + `ws` 8 (server), Render Blueprint (`render.yaml`).

---

## Changes from the approved design (read first)

The user agreed to "actions + full state" sync. Mapping the engine showed it can be simpler still, with the same
outcome:

- **No action replay, no shared seed, no state hash.** Locally, every action ends in "mutate state → `renderAll()` →
  `playEvent(ev)`". The receiving phone does exactly that with the sender's captured `(state, ev)` pairs. The engine
  never re-runs an action on the receiving phone, so randomness does not matter and « désynchronisation » cannot
  happen.
- **Team = the current team (first 4 of `squad`)**, encoded like the friend trainer cards (`[id, learnedTm, item, shiny,
  inheritedMove]`). There is no saved-team picker in v1.
- **No level scaling needed:** player Pokémon have no level (`makeUnit` gives allies `lv: null`), and the Duel already
  builds both sides with the same rules. Items, learned TM and inherited move are applied to both sides.
- **Team checks happen on both phones** (the existing friend-card sanitizer, extracted). The server only checks the
  message shape, so it does not have to import the browser engine.
- **The board is not flipped for player 2**: as in the local Duel, player 2's team starts on the far side. Flipping is
  a follow-up.
- **Nothing is recorded:** the local Duel's history in `PROFILE.duel433` is skipped for online battles, and an online
  battle in progress is never saved for "resume".

## Message protocol

Client → server:

| `t` | Fields | When |
| --- | --- | --- |
| `hello` | `id`, `name`, `v` (game version) | on every (re)connect |
| `challenge` | `to`, `team` | tap « Défier » |
| `cancel` | — | cancel your outgoing challenge |
| `answer` | `from`, `ok`, `team` (if ok) | accept / decline |
| `turn` | `n`, `steps: [{ s, ev }]`, `state`, `final` | end of your turn, or the battle ended during it |
| `forfeit` | — | « Forfait » |

Server → client:

| `t` | Fields |
| --- | --- |
| `lobby` | `players: [{ id, name, busy }]` (same version, not you) |
| `challenged` | `from`, `name` |
| `challengeEnd` | `reason`: `declined` / `expired` / `cancelled` / `gone`, `name` |
| `start` | `match`, `me` (1 or 2), `names`, `teams`, `terrain` |
| `turn` | `n`, `steps`, `state`, `final` |
| `clock` | `j` (whose turn), `ms` (time left) |
| `timeout` | — (sent to the active player) |
| `paused` | `ms` (opponent has this long to come back) |
| `resumed` | — |
| `resume` | `state` (or `null`), `n`, `j` |
| `over` | `winner` (0, 1, 2 or `null`), `reason`: `done` / `forfeit` / `timeouts` / `disconnect` / `abandon` |
| `error` | `msg` (French, shown as a toast) |

`n` counts turn messages from 0. The server accepts a `turn` only from the active seat with the expected `n`.

---

### Task 1: Server, lobby and challenges (test first)

**Files:**
- Create: `server/package.json`, `server/index.js`, `server/lobby.js`, `server/test/smoke.js`
- Modify: `eslint.config.js` (Node globals for `server/**`), `.gitignore` (if it lacks `node_modules/` anywhere)

**Step 1: Create `server/package.json`**

```json
{
  "name": "pokemon-resonance-online",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": { "start": "node index.js", "test": "node test/smoke.js" },
  "dependencies": { "ws": "^8.18.0" }
}
```

Run: `cd server && npm install` (creates `server/package-lock.json`; commit it, Render runs `npm ci`).

**Step 2: Add Node globals for the server in `eslint.config.js`**

Add `'server/**/*.js'` to the `files` list of the block that sets `globals.node`.

**Step 3: Write the failing smoke test `server/test/smoke.js`**

It starts the server in-process on a random port with short timers and drives fake clients. Use plain `node:assert`.

```js
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../index.js';

const T = { turnMs: 300, reconnectMs: 300, challengeMs: 300, maxTimeouts: 3 };

function client(url, id, name, v = 'test') {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex(w => w.t === m.t);
    if (i >= 0) {
      waiters.splice(i, 1)[0].resolve(m);
    } else {
      inbox.push(m);
    }
  });
  const next = t =>
    new Promise((resolve, reject) => {
      const i = inbox.findIndex(m => m.t === t);
      if (i >= 0) {
        return resolve(inbox.splice(i, 1)[0]);
      }
      waiters.push({ t, resolve });
      setTimeout(() => reject(new Error(`${name}: no "${t}" message`)), 2000);
    });
  const send = m => ws.send(JSON.stringify(m));
  const open = new Promise(r => ws.on('open', r)).then(() => send({ t: 'hello', id, name, v }));
  return { ws, next, send, open, inbox };
}

const TEAM = [['salameche', 0, 0, 0, 0]];
const wait = ms => new Promise(r => setTimeout(r, ms));

const server = await startServer({ port: 0, ...T });
const url = `ws://localhost:${server.port}`;

// lobby: each sees the other, not other versions
const a = client(url, 'aaaaaa', 'Alice');
const b = client(url, 'bbbbbb', 'Bob');
const c = client(url, 'cccccc', 'Carl', 'other');
await Promise.all([a.open, b.open, c.open]);
await wait(50);
const lastLobby = cl => cl.inbox.filter(m => m.t === 'lobby').pop();
assert.deepEqual(lastLobby(a).players.map(p => p.name), ['Bob']);
assert.deepEqual(lastLobby(c).players, []);

// challenge expires
a.send({ t: 'challenge', to: 'bbbbbb', team: TEAM });
assert.equal((await b.next('challenged')).name, 'Alice');
assert.equal((await a.next('challengeEnd')).reason, 'expired');

// declined
a.send({ t: 'challenge', to: 'bbbbbb', team: TEAM });
await b.next('challenged');
b.send({ t: 'answer', from: 'aaaaaa', ok: false });
assert.equal((await a.next('challengeEnd')).reason, 'declined');

// accepted: both get start with opposite seats and both teams
a.send({ t: 'challenge', to: 'bbbbbb', team: TEAM });
await b.next('challenged');
b.send({ t: 'answer', from: 'aaaaaa', ok: true, team: TEAM });
const [sa, sb] = await Promise.all([a.next('start'), b.next('start')]);
assert.equal(sa.me + sb.me, 3);
assert.equal(sa.teams.length, 2);
const [p1, p2] = sa.me === 1 ? [a, b] : [b, a];
await Promise.all([p1.next('clock'), p2.next('clock')]);

// a turn is relayed; out-of-order turns are refused
p2.send({ t: 'turn', n: 0, steps: [], state: { x: 1 }, final: false });
await wait(50);
assert.equal(p1.inbox.some(m => m.t === 'turn'), false);
p1.send({ t: 'turn', n: 0, steps: [{ s: { x: 0 }, ev: [] }], state: { x: 1 }, final: false });
const relayed = await p2.next('turn');
assert.deepEqual(relayed.state, { x: 1 });
assert.equal((await p2.next('clock')).j, 2);

// timeout goes to the active player
await p2.next('timeout');

// disconnect then reconnect within the delay: resume with the last state
p2.ws.close();
assert.ok((await p1.next('paused')).ms > 0);
const p2b = client(url, p2 === a ? 'aaaaaa' : 'bbbbbb', 'Again');
await p2b.open;
await p2b.next('start');
const r = await p2b.next('resume');
assert.deepEqual(r.state, { x: 1 });
assert.equal(r.j, 2);
await p1.next('resumed');

// forfeit ends the match for both
p2b.send({ t: 'forfeit' });
const [o1, o2] = await Promise.all([p1.next('over'), p2b.next('over')]);
assert.equal(o1.winner, 1);
assert.equal(o2.reason, 'forfeit');

// disconnect without coming back: the other player wins
p1.send({ t: 'challenge', to: p2 === a ? 'aaaaaa' : 'bbbbbb', team: TEAM });
await p2b.next('challenged');
p2b.send({ t: 'answer', from: p1 === a ? 'aaaaaa' : 'bbbbbb', ok: true, team: TEAM });
const s2 = await p1.next('start');
p2b.ws.close();
const o3 = await p1.next('over');
assert.equal(o3.reason, 'disconnect');
assert.equal(o3.winner, s2.me);

[a, b, c, p2b].forEach(x => x.ws.close());
await server.close();
console.warn('smoke: ok');
```

**Step 4: Run it to see it fail**

Run: `cd server && npm test`
Expected: FAIL, `Cannot find module '../index.js'`.

**Step 5: Write `server/index.js`**

```js
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createLobby } from './lobby.js';

/** Starts the HTTP + WebSocket server. Timers can be shortened for tests. */
export function startServer({ port = Number(process.env.PORT) || 8787, ...timers } = {}) {
  const http = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const wss = new WebSocketServer({ server: http, maxPayload: 1 << 20 });
  const lobby = createLobby(timers);
  wss.on('connection', ws => lobby.connect(ws));
  return new Promise(resolve => {
    http.listen(port, () =>
      resolve({
        port: http.address().port,
        close: () =>
          new Promise(r => {
            lobby.stop();
            wss.clients.forEach(ws => ws.terminate());
            wss.close(() => http.close(() => r()));
          }),
      })
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().then(s => console.warn(`online server listening on ${s.port}`));
}
```

**Step 6: Write `server/lobby.js`**

```js
const NAME_MAX = 16;
const ID_RE = /^[a-z0-9]{6,24}$/;
const TERRAINS = ['arene', 'gue', 'roche', 'herbes', 'stade'];
const RATE_PER_SECOND = 20;

const cleanName = s =>
  String(s == null ? '' : s)
    .replace(/[<>&"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX) || 'Dresseur';

// Shape only: the phones check species, moves and items against the game data.
const validTeam = t =>
  Array.isArray(t) &&
  t.length >= 1 &&
  t.length <= 4 &&
  t.every(
    x =>
      Array.isArray(x) &&
      x.length <= 5 &&
      x.every(v => (typeof v === 'string' && v.length <= 40) || (typeof v === 'number' && Number.isFinite(v)))
  );

export function createLobby(options = {}) {
  const T = { turnMs: 60000, reconnectMs: 60000, challengeMs: 30000, maxTimeouts: 3, ...options };
  const players = new Map(); // id → { id, name, v, ws, match, challenge }
  let nextMatch = 1;
  const allMatches = new Set();

  const send = (p, msg) => {
    if (p && p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify(msg));
    }
  };

  function broadcastLobby() {
    for (const p of players.values()) {
      if (!p.ws) {
        continue;
      }
      const list = [...players.values()]
        .filter(o => o !== p && o.ws && o.v === p.v)
        .map(o => ({ id: o.id, name: o.name, busy: !!o.match }));
      send(p, { t: 'lobby', players: list });
    }
  }

  function clearChallenge(p, reason) {
    const c = p.challenge;
    if (!c) {
      return;
    }
    clearTimeout(c.timer);
    p.challenge = null;
    const target = players.get(c.to);
    if (reason) {
      send(p, { t: 'challengeEnd', reason, name: target ? target.name : '' });
      send(target, { t: 'challengeEnd', reason: reason === 'declined' ? 'declined' : 'cancelled', name: p.name });
    }
  }

  const seatOf = (m, p) => m.seats.indexOf(p.id) + 1;
  const bySeat = (m, j) => players.get(m.seats[j - 1]);

  function startClock(m, ms = T.turnMs) {
    clearTimeout(m.timer);
    m.deadline = Date.now() + ms;
    m.seats.forEach((_id, i) => send(bySeat(m, i + 1), { t: 'clock', j: m.j, ms }));
    m.timer = setTimeout(() => onTimeout(m), ms);
  }

  function onTimeout(m) {
    const j = m.j;
    m.timeouts[j - 1]++;
    if (m.timeouts[j - 1] >= T.maxTimeouts) {
      endMatch(m, 3 - j, 'timeouts');
      return;
    }
    send(bySeat(m, j), { t: 'timeout' });
    startClock(m); // fallback if the phone never answers
  }

  function startMatch(a, teamA, b, teamB) {
    const swap = Math.random() < 0.5;
    const [p1, p2] = swap ? [b, a] : [a, b];
    const [t1, t2] = swap ? [teamB, teamA] : [teamA, teamB];
    const m = {
      id: String(nextMatch++),
      seats: [p1.id, p2.id],
      names: [p1.name, p2.name],
      teams: [t1, t2],
      terrain: TERRAINS[Math.floor(Math.random() * TERRAINS.length)],
      j: 1,
      n: 0,
      state: null,
      timeouts: [0, 0],
      timer: null,
      dropTimer: null,
      deadline: 0,
    };
    allMatches.add(m);
    p1.match = m;
    p2.match = m;
    [p1, p2].forEach((p, i) => send(p, startMessage(m, i + 1)));
    startClock(m);
    broadcastLobby();
  }

  const startMessage = (m, me) => ({
    t: 'start',
    match: m.id,
    me,
    names: m.names,
    teams: m.teams,
    terrain: m.terrain,
  });

  function endMatch(m, winner, reason) {
    clearTimeout(m.timer);
    clearTimeout(m.dropTimer);
    allMatches.delete(m);
    m.seats.forEach(id => {
      const p = players.get(id);
      if (!p) {
        return;
      }
      send(p, { t: 'over', winner, reason });
      p.match = null;
      if (!p.ws) {
        players.delete(id);
      }
    });
    broadcastLobby();
  }

  function onTurn(p, msg) {
    const m = p.match;
    if (!m || seatOf(m, p) !== m.j || msg.n !== m.n || !Array.isArray(msg.steps)) {
      return;
    }
    m.n++;
    m.state = msg.state;
    m.timeouts[m.j - 1] = 0;
    send(bySeat(m, 3 - m.j), { t: 'turn', n: msg.n, steps: msg.steps, state: msg.state, final: !!msg.final });
    if (msg.final) {
      endMatch(m, null, 'done');
      return;
    }
    m.j = 3 - m.j;
    startClock(m);
  }

  function onChallenge(p, msg) {
    const target = players.get(msg.to);
    if (!target || target === p || !target.ws || target.v !== p.v || target.match || p.match || !validTeam(msg.team)) {
      send(p, { t: 'error', msg: 'Ce dresseur n’est plus disponible.' });
      return;
    }
    if (p.challenge || [...players.values()].some(o => o.challenge && o.challenge.to === target.id)) {
      send(p, { t: 'error', msg: 'Ce dresseur a déjà un défi en attente.' });
      return;
    }
    p.challenge = { to: target.id, team: msg.team, timer: setTimeout(() => clearChallenge(p, 'expired'), T.challengeMs) };
    send(target, { t: 'challenged', from: p.id, name: p.name });
  }

  function onAnswer(p, msg) {
    const from = players.get(msg.from);
    const c = from && from.challenge;
    if (!c || c.to !== p.id) {
      return;
    }
    if (!msg.ok) {
      clearChallenge(from, 'declined');
      return;
    }
    if (!validTeam(msg.team) || p.match || from.match || !from.ws) {
      clearChallenge(from, 'gone');
      return;
    }
    clearTimeout(c.timer);
    from.challenge = null;
    startMatch(from, c.team, p, msg.team);
  }

  function hello(ws, msg) {
    if (!ID_RE.test(String(msg.id || ''))) {
      ws.close(1008, 'id');
      return null;
    }
    let p = players.get(msg.id);
    if (p && p.ws && p.ws !== ws) {
      p.ws.close(4000, 'replaced');
    }
    if (!p) {
      p = { id: msg.id, match: null, challenge: null };
      players.set(p.id, p);
    }
    Object.assign(p, { ws, name: cleanName(msg.name), v: String(msg.v || '').slice(0, 20) });
    if (p.match) {
      resume(p);
    }
    broadcastLobby();
    return p;
  }

  function resume(p) {
    const m = p.match;
    clearTimeout(m.dropTimer);
    m.dropTimer = null;
    const me = seatOf(m, p);
    send(p, startMessage(m, me));
    send(p, { t: 'resume', state: m.state, n: m.n, j: m.j });
    send(bySeat(m, 3 - me), { t: 'resumed' });
    startClock(m, Math.max(10000, Math.min(T.turnMs, m.paused || T.turnMs)));
  }

  function dropped(p) {
    p.ws = null;
    clearChallenge(p, null);
    for (const o of players.values()) {
      if (o.challenge && o.challenge.to === p.id) {
        clearChallenge(o, 'gone');
      }
    }
    const m = p.match;
    if (!m) {
      players.delete(p.id);
      broadcastLobby();
      return;
    }
    if (m.dropTimer) {
      endMatch(m, 0, 'abandon'); // both gone
      return;
    }
    clearTimeout(m.timer);
    m.paused = Math.max(0, m.deadline - Date.now());
    const other = 3 - seatOf(m, p);
    send(bySeat(m, other), { t: 'paused', ms: T.reconnectMs });
    m.dropTimer = setTimeout(() => endMatch(m, other, 'disconnect'), T.reconnectMs);
    broadcastLobby();
  }

  function connect(ws) {
    let me = null,
      count = 0,
      windowStart = Date.now();
    ws.on('message', raw => {
      const now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > RATE_PER_SECOND) {
        ws.close(1008, 'rate');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg.t !== 'string') {
        return;
      }
      if (msg.t === 'hello') {
        me = hello(ws, msg);
        return;
      }
      if (!me || me.ws !== ws) {
        return;
      }
      if (msg.t === 'challenge') {
        onChallenge(me, msg);
      } else if (msg.t === 'cancel') {
        clearChallenge(me, 'cancelled');
      } else if (msg.t === 'answer') {
        onAnswer(me, msg);
      } else if (msg.t === 'turn') {
        onTurn(me, msg);
      } else if (msg.t === 'forfeit' && me.match) {
        endMatch(me.match, 3 - seatOf(me.match, me), 'forfeit');
      }
    });
    ws.on('close', () => {
      if (me && me.ws === ws) {
        dropped(me);
      }
    });
  }

  function stop() {
    allMatches.forEach(m => {
      clearTimeout(m.timer);
      clearTimeout(m.dropTimer);
    });
    players.forEach(p => p.challenge && clearTimeout(p.challenge.timer));
  }

  return { connect, stop };
}
```

**Step 7: Run the smoke test**

Run: `cd server && npm test`
Expected: `smoke: ok`, exit code 0. Fix the server (not the test) until it passes. Then run `npm run lint` at the
root and make it clean.

**Step 8: Commit**

```bash
git add server eslint.config.js
git commit -m "Add the online battle server with its lobby, challenges, turn relay, clocks and reconnection"
```

---

### Task 2: Deploy the server and point the client at it

**Files:**
- Modify: `render.yaml`
- Create: `src/engine/modes/online-config.js`

**Step 1: Add the server service and the client's build variable in `render.yaml`**

Under the static site's `envVars`, add:

```yaml
      - key: VITE_ONLINE_HOST
        fromService:
          type: web
          name: pokemon-resonance-online
          property: host
```

Append a second service:

```yaml
  # Serveur des combats en ligne : salon, défis, relais des tours (état en mémoire).
  - type: web
    name: pokemon-resonance-online
    runtime: node
    plan: free
    branch: main
    rootDir: server
    autoDeployTrigger: commit
    buildCommand: npm ci
    startCommand: node index.js
    healthCheckPath: /
    envVars:
      - key: NODE_VERSION
        value: '22'
```

**Step 2: Write `src/engine/modes/online-config.js`**

```js
import { version } from '../../../package.json';

/** WebSocket address of the online battle server: Render's host in production, the local server in dev. */
export const ONLINE_URL = import.meta.env.VITE_ONLINE_HOST
  ? `wss://${import.meta.env.VITE_ONLINE_HOST}`
  : `ws://${location.hostname || 'localhost'}:8787`;

/** Only players on the same build can battle: two engines must agree on every rule. */
export const ONLINE_VERSION = version;
```

Using `location.hostname` in dev lets a phone on the same Wi-Fi reach the dev server
(`npm run dev -- --host`).

**Step 3: Check the build**

Run: `npm run build`
Expected: success (Vite inlines `package.json`'s `version`).

**Step 4: Commit**

```bash
git add render.yaml src/engine/modes/online-config.js
git commit -m "Declare the online battle server on Render and give the client its address"
```

---

### Task 3: Share the team encoding with friend cards

**Files:**
- Modify: `src/engine/modes/friend-challenges.js` (`exportSquadCode` ~line 99, `sanitizeFriend` ~line 37,
  `onCombat` ~line 275)

**Step 1: Extract three exported helpers, with no behaviour change**

- `export function squadTeam()`: the `T` array built in `exportSquadCode` (`squad.slice(0, 4).map(...)`).
  `exportSquadCode` calls it.
- `export function sanitizeTeam(t)`: the `t` computation in `sanitizeFriend` (filter, `slice(0, 4)`, map to the
  5-field tuple). `sanitizeFriend` calls it.
- `export function applyTeamExtras(u, x)`: the body of the `A.t.forEach` loop in `onCombat`, from
  `[x[1], x[4]].forEach(...)` down to the `lentille` check. `onCombat` calls it for each unit.

**Step 2: Verify**

Run: `npm run lint && npm run build`. Then, in the dev game (`preview_start` name `game`): Home › trainer card shows a
`RES-` code, adding it back from « Ajouter » gives « C’est votre propre carte », and fighting a friend still shows its
held items in the battle log.

**Step 3: Commit**

```bash
git add src/engine/modes/friend-challenges.js
git commit -m "Export the friend card's team encoding, checks and held-item effects for reuse"
```

---

### Task 4: An `event` hook where events are played

**Files:**
- Modify: `src/engine/core/hooks.js` (doc comment + `HOOKS` object)
- Modify: `src/engine/combat/move-effects.js:1062` (`playEvent`)

**Step 1:** In the "Interface" part of the comment add
`event(ev)                playEvent(): an action's events, after the state changed, before they play`, and add
`event: [],` to `HOOKS`.

**Step 2:** First line of `playEvent(ev)`: `hook('event', ev);` (import `hook` from `../core/hooks.js` if it is not
already imported there).

**Step 3:** `npm run lint`, then play one ordinary battle in the dev game: nothing changes.

**Step 4: Commit**

```bash
git add src/engine/core/hooks.js src/engine/combat/move-effects.js
git commit -m "Add an event hook that fires each time a battle action's events are played"
```

---

### Task 5: Let the Duel run with a remote player

**Files:**
- Modify: `src/engine/modes/duel.js`
- Modify: `src/engine/state/saves.js:207` (`battleNow`)

All changes key on `S.online` (a boolean set from the scenario in Task 6). Local duels are unchanged.

**Step 1: Export `duelScene`** (`function duelScene(C)` → `export function duelScene(C)`).

**Step 2: In the `HOOKS.creation` handler in `init()`**, after `S.noCatch = true;` add
`S.online = !!D0.online;`.

**Step 3: `handoff(j, force)`**: first line after `if (!D) return;`:

```js
  if (battle.online) {
    onlineHandoff(j); // online battle: the other phone takes over (modes/online-battle.js)
    return;
  }
```

Import `onlineHandoff` and `onlineSeat` from `./online-battle.js` (circular import is fine: used at call time only).

**Step 4: `duelEnd(S, rew)`**: wrap the `PROFILE.duel433` history block (`const P0 = ...` to `.slice(-12);`) in
`if (!S.online) { ... }`: online battles record nothing.

**Step 5: Forfeit from `#bQuit`** (capture listener in `init()`): change `if (ui.busy) { return; }` to
`if (ui.busy && !battle.online) { return; }` (you can forfeit while the opponent plays). In the `forfait` branch of
the `[data-forfeit-dialog]` listener, use `battle.forfeit = battle.online ? onlineSeat() : battle.duel433.j;` and the
matching name for the log line. In the `abandon` overlay call, pass the online player's own seat and name when
`battle.online`.

**Step 6: Result buttons**: in the `#cbResult [data-res]` listener, right after `$('#cbResult').hidden = true;`:

```js
      if (battle.online) {
        leaveDuel(); // back to Camp › En ligne
        return;
      }
```

**Step 7: `leaveDuel()`**: read `const online = !!(battle && battle.online);` before `__set_battle(null)`, and set
`SCREEN_STATE.campTab = online ? 'online' : 'duel';`.

**Step 8: `battleNow()` in `saves.js`**: first lines:

```js
  if (battle && battle.online) {
    CLOUD_SAVE.lastBattle = null; // an online battle cannot be resumed alone
    return null;
  }
```

**Step 9:** `npm run lint`. Play a local Duel to the end in the dev game (Camp › Duel): handoff screen, forfeit and
« Rejouer » behave as before. (The online imports resolve once Task 6 exists; do Steps 3 and 5 together with Task 6 if
the build must stay green between commits.)

**Step 10: Commit** together with Task 6.

---

### Task 6: Engine module `modes/online-battle.js`

**Files:**
- Create: `src/engine/modes/online-battle.js`
- Modify: `src/engine/index.js` (import its `init` and append it at the **end** of `STARTUP`, after `duel.js`, so its
  `HOOKS.combat` handler runs after the Duel's)

**Step 1: Write the module**

```js
/* Online battles (Camp › En ligne): a public lobby on the online server, challenges, then a Duel
   between two phones. The active phone plays the Duel engine as usual; each step it plays (state +
   events, captured by the `event` hook) is sent at the end of its turn, and the other phone shows
   those steps and then takes on the final state. Nothing is saved or rewarded. */
import { POKEMON, SCENARIOS } from '../pokemon/pokemon.js';
import { PROFILE } from '../state/game-state.js';
import { OBSTACLES } from '../combat/synergies-obstacles.js';
import {
  battle,
  __set_battle,
  __set_selectedScenario,
  autoSel,
  backToPrep,
  buildBoard,
  finish,
  launch,
  renderAll,
  ui,
} from '../combat/ui.js';
import { playEvent } from '../combat/move-effects.js';
import { battleDelay } from '../combat/quick-battle.js';
import { turnBanner } from '../progression/prestige.js';
import { HOOKS } from '../core/hooks.js';
import { goTo } from '../core/navigation.js';
import { readLS, toast, wait, writeLS } from '../core/utils.js';
import { vibrate } from '../audio/sound-effects.js';
import { SCREEN_STATE } from '../ui/screen-state.js';
import { refreshBattle } from '../../screens/combat/battle/battleStore.js';
import { CAMP_TABS, renderCampPage } from './camp-challenges.js';
import { duelPassTurn, duelScene } from './duel.js';
import { applyTeamExtras, sanitizeTeam, squadTeam } from './friend-challenges.js';
import { ONLINE_URL, ONLINE_VERSION } from './online-config.js';

/** Lobby and match state, read by the Camp tab and the battle footer. */
export const ONLINE = {
  status: 'off', // off | connecting | waking | on | lost
  players: [],
  incoming: null, // { from, name }
  outgoing: null, // { to, name }
  match: null, // { id, me, names }
  clock: null, // { j, end }
  paused: null, // { end }
};

let socket = null,
  retry = 0,
  retryTimer = null,
  wakeTimer = null,
  recording = false,
  steps = [],
  turnNo = 0,
  replay = Promise.resolve(),
  warnTimer = null;

export const onlineSeat = () => (ONLINE.match ? ONLINE.match.me : 0);
const myTurn = () => !!(battle && battle.online && ONLINE.match && battle.duel433.j === ONLINE.match.me);

function playerId() {
  let id = readLS('onlineId', '');
  if (!/^[a-z0-9]{6,24}$/.test(id)) {
    id = (Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/[^a-z0-9]/g, '').slice(0, 16);
    writeLS('onlineId', id);
  }
  return id;
}

function refresh() {
  if (SCREEN_STATE.campTab === 'online') {
    renderCampPage();
  }
  if (battle && battle.online) {
    refreshBattle('foot');
  }
}

function send(msg) {
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify(msg));
  }
}

/* ---------- connection ---------- */

export function onlineConnect() {
  if (socket) {
    return;
  }
  clearTimeout(retryTimer);
  ONLINE.status = 'connecting';
  const ws = new WebSocket(ONLINE_URL);
  socket = ws;
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => {
    if (ONLINE.status === 'connecting') {
      ONLINE.status = 'waking'; // Render's free plan: the server sleeps when idle
      refresh();
    }
  }, 3000);
  ws.onopen = () => {
    retry = 0;
    ONLINE.status = 'on';
    send({ t: 'hello', id: playerId(), name: PROFILE.name || 'Dresseur', v: ONLINE_VERSION });
    refresh();
  };
  ws.onmessage = e => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    onMessage(m);
  };
  ws.onclose = () => {
    if (socket !== ws) {
      return;
    }
    socket = null;
    ONLINE.players = [];
    ONLINE.incoming = null;
    ONLINE.outgoing = null;
    ONLINE.status = 'lost';
    refresh();
    if (ONLINE.match || SCREEN_STATE.campTab === 'online') {
      retryTimer = setTimeout(onlineConnect, Math.min(10000, 1000 * 2 ** retry++));
    }
  };
}

export function onlineDisconnect() {
  if (ONLINE.match || !socket) {
    return;
  }
  const ws = socket;
  socket = null;
  ws.close();
  clearTimeout(retryTimer);
  Object.assign(ONLINE, { status: 'off', players: [], incoming: null, outgoing: null });
}

/* ---------- messages ---------- */

const END_TEXT = {
  declined: n => `${n} a refusé le défi.`,
  expired: n => `${n} n’a pas répondu.`,
  cancelled: n => `${n} a annulé le défi.`,
  gone: n => `${n} n’est plus disponible.`,
};

function onMessage(m) {
  if (m.t === 'lobby') {
    ONLINE.players = Array.isArray(m.players) ? m.players : [];
  } else if (m.t === 'challenged') {
    ONLINE.incoming = { from: m.from, name: m.name };
    toast(`${m.name} vous défie !`);
    vibrate([40, 60, 40]);
  } else if (m.t === 'challengeEnd') {
    if (ONLINE.outgoing || ONLINE.incoming) {
      toast((END_TEXT[m.reason] || END_TEXT.gone)(m.name || 'Le dresseur'));
    }
    ONLINE.outgoing = null;
    ONLINE.incoming = null;
  } else if (m.t === 'error') {
    ONLINE.outgoing = null;
    toast(m.msg);
  } else if (m.t === 'start') {
    onStart(m);
  } else if (m.t === 'turn') {
    replay = replay.then(() => showTurn(m));
  } else if (m.t === 'resume') {
    onResume(m);
  } else if (m.t === 'clock') {
    onClock(m);
  } else if (m.t === 'timeout') {
    onTimeout();
  } else if (m.t === 'paused') {
    ONLINE.paused = { end: Date.now() + m.ms };
    ONLINE.clock = null;
  } else if (m.t === 'resumed') {
    ONLINE.paused = null;
  } else if (m.t === 'over') {
    // after any turn still being shown: the final turn arrives just before `over`
    replay = replay.then(() => onOver(m));
  }
  refresh();
}

/* ---------- lobby actions (data-online buttons, Camp › En ligne) ---------- */

function onLobbyClick(e) {
  const c = e.target.closest('[data-online-challenge]');
  if (c) {
    const id = c.dataset.onlineChallenge,
      p = ONLINE.players.find(x => x.id === id);
    if (!p || p.busy || ONLINE.outgoing) {
      return;
    }
    const team = squadTeam();
    if (!team.length) {
      return void toast('Composez d’abord une équipe.');
    }
    ONLINE.outgoing = { to: id, name: p.name };
    send({ t: 'challenge', to: id, team });
    refresh();
    return;
  }
  const b = e.target.closest('[data-online]');
  if (!b) {
    return;
  }
  const a = b.dataset.online;
  if (a === 'retry') {
    onlineConnect();
  } else if (a === 'cancel' && ONLINE.outgoing) {
    send({ t: 'cancel' });
    ONLINE.outgoing = null;
  } else if ((a === 'accept' || a === 'decline') && ONLINE.incoming) {
    const team = a === 'accept' ? squadTeam() : null;
    if (a === 'accept' && !team.length) {
      return void toast('Composez d’abord une équipe.');
    }
    send({ t: 'answer', from: ONLINE.incoming.from, ok: a === 'accept', team });
    ONLINE.incoming = null;
  }
  refresh();
}

/* ---------- match ---------- */

function onStart(m) {
  if (ONLINE.match && ONLINE.match.id === m.match && battle && battle.online) {
    return; // reconnection: the battle is still on this phone
  }
  const teams = (m.teams || []).map(t => sanitizeTeam(t));
  if (teams.length !== 2 || teams.some(t => !t.length)) {
    toast('Équipe adverse illisible : combat annulé.');
    send({ t: 'forfeit' });
    return;
  }
  ONLINE.match = { id: m.match, me: m.me, names: m.names };
  ONLINE.incoming = null;
  ONLINE.outgoing = null;
  ONLINE.paused = null;
  turnNo = 0;
  steps = [];
  replay = Promise.resolve();
  const X = duelScene({
    terrain: m.terrain,
    timeOfDay: 'jour',
    lim: 10,
    sizeValue: 4,
    names: m.names,
    picks: teams.map(t => t.map(x => x[0])),
  });
  Object.assign(X.D, {
    n: 'Combat en ligne',
    lvl: `${m.names[0]} contre ${m.names[1]}`,
    d: 'Combat en ligne',
    online: 1,
    onlineTeams: teams,
    at: POKEMON[teams[1][0][0]].t[0],
  });
  SCENARIOS.duel433 = X.D;
  OBSTACLES.duel433 = X.O;
  if (battle) {
    backToPrep();
  }
  __set_selectedScenario('duel433');
  goTo('combat');
  launch();
  if (m.me === 1) {
    startMyTurn();
  } else {
    lockInput();
  }
}

/** Both players' learned moves and held items (the Duel builds plain species). */
function onCombat(S, _opt, D0) {
  if (!D0 || !D0.online || !D0.onlineTeams) {
    return;
  }
  D0.onlineTeams.forEach((team, i) =>
    team.forEach((x, j) => {
      const u = S.units.find(v => v.uid === (i === 0 ? 'a' : 'e') + j);
      if (u) {
        applyTeamExtras(u, x);
      }
    })
  );
}

function snapshot() {
  return JSON.parse(JSON.stringify(battle));
}

function onEvent(ev) {
  if (recording && battle && battle.online) {
    steps.push({ s: snapshot(), ev });
  }
}

function sendTurn(final) {
  send({ t: 'turn', n: turnNo, steps, state: snapshot(), final });
  turnNo++;
  steps = [];
  recording = false;
}

/** Called by the Duel when the turn passes to player j (modes/duel.js handoff). */
export function onlineHandoff(j) {
  if (!ONLINE.match || j === ONLINE.match.me || !recording) {
    return;
  }
  sendTurn(false);
  lockInput();
  turnBanner('Manche ' + battle.round, ONLINE.match.names[j - 1]);
}

function lockInput() {
  ui.busy = true;
  Object.assign(ui, { sel: null, selE: null, mode: null, mi: null, pk: null, pv: null, undo: null, tile: null });
  renderAll();
}

function startMyTurn() {
  recording = true;
  steps = [];
  ui.busy = false;
  autoSel();
  renderAll();
  turnBanner('Manche ' + battle.round, 'À vous de jouer');
  vibrate(30);
}

function adopt(state) {
  __set_battle(state);
  Object.assign(ui, { sel: null, selE: null, mode: null, mi: null, pk: null, pv: null, undo: null, tile: null });
  ui.busy = true;
}

async function showTurn(m) {
  if (!ONLINE.match || !battle || !battle.online) {
    return;
  }
  for (const st of m.steps || []) {
    if (!ONLINE.match || !battle || battle.over) {
      return;
    }
    adopt(st.s);
    renderAll();
    playEvent(st.ev || []);
    await wait(battleDelay(200, 380, 900));
  }
  if (!ONLINE.match || !battle || battle.over) {
    return;
  }
  adopt(m.state);
  buildBoard();
  renderAll();
  turnNo = m.n + 1;
  if (battle.over) {
    finish();
    return;
  }
  if (myTurn()) {
    startMyTurn();
  }
}

function onResume(m) {
  const sameBattle = battle && battle.online && turnNo === m.n;
  turnNo = m.n;
  if (m.state && !sameBattle) {
    adopt(m.state);
    buildBoard();
    renderAll();
  }
  if (m.j === ONLINE.match.me) {
    if (!recording) {
      startMyTurn();
    }
  } else {
    recording = false;
    lockInput();
  }
}

function onClock(m) {
  ONLINE.paused = null;
  ONLINE.clock = { j: m.j, end: Date.now() + m.ms };
  clearTimeout(warnTimer);
  if (ONLINE.match && m.j === ONLINE.match.me && m.ms > 10000) {
    warnTimer = setTimeout(() => vibrate([60, 60, 60]), m.ms - 10000);
  }
}

/** Time is up: the Pokémon that have not acted wait, and the turn passes. */
async function onTimeout() {
  if (!myTurn() || !recording) {
    return;
  }
  for (let i = 0; i < 20 && ui.busy; i++) {
    await wait(300); // let the current animation finish
  }
  if (myTurn() && recording && !ui.busy) {
    toast('Temps écoulé : le tour passe.');
    duelPassTurn();
  }
}

function onBattleEnd() {
  if (!battle || !battle.online || !ONLINE.match) {
    return;
  }
  if (recording) {
    sendTurn(true);
  } else if (battle.forfeit === ONLINE.match.me) {
    send({ t: 'forfeit' });
  }
}

const OVER_TEXT = {
  timeouts: 'trois tours sans jouer',
  disconnect: 'déconnexion',
  forfeit: 'forfait',
};

function onOver(m) {
  const M = ONLINE.match;
  ONLINE.match = null;
  ONLINE.clock = null;
  ONLINE.paused = null;
  recording = false;
  clearTimeout(warnTimer);
  refresh();
  if (!M || !battle || !battle.online || battle.over) {
    return;
  }
  if (m.winner === 1 || m.winner === 2) {
    toast(`Fin du combat : ${OVER_TEXT[m.reason] || 'abandon'}.`);
    battle.forfeit = 3 - m.winner;
    battle.over = 'win';
    ui.busy = false;
    finish();
  } else if (m.winner === 0) {
    toast('Combat annulé : les deux dresseurs sont partis.');
  }
}

/** Battle footer while online: text when it is not your turn, or null. */
export function onlineFooter() {
  if (!battle || !battle.online || battle.over || !ONLINE.match) {
    return null;
  }
  const other = ONLINE.match.names[2 - ONLINE.match.me];
  if (ONLINE.paused) {
    return { button: 'En attente…', phase: `${other} s’est déconnecté. Il a une minute pour revenir.` };
  }
  if (!myTurn()) {
    return { button: `Au tour de ${other}…`, phase: `${other} joue.` };
  }
  return null;
}

// Startup statements, run in their original order (see index.js).
export function init() {
  if (!CAMP_TABS.some(x => x[0] === 'online')) {
    CAMP_TABS.push(['online', 'En ligne']);
  }
  HOOKS.combat.push(onCombat);
  HOOKS.event.push(onEvent);
  HOOKS.battleEnd.push(onBattleEnd);
  document.addEventListener('click', onLobbyClick);
  // leaving the En ligne tab (or the Camp) takes you out of the lobby
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-camp-tab]');
    if (t && t.dataset.campTab === 'online') {
      onlineConnect();
    } else if (t) {
      onlineDisconnect();
    }
  });
  HOOKS.page.push(() => {
    if (SCREEN_STATE.campTab !== 'online' && !ONLINE.match) {
      onlineDisconnect();
    }
  });
}
```

Notes for the implementer:

- Check that `HOOKS.page` and `HOOKS.battleEnd` exist (both are listed in `core/hooks.js`). If the camp tab is opened by
  some other path than a `[data-camp-tab]` click (a news link, `SCREEN_STATE.campTab = 'online'` then `goTo('camp')`),
  also call `onlineConnect()` from the Online tab's first render (Task 7 does this).
- `flushSync` in a store: `refresh()` can run inside a WebSocket callback, which is fine (not during a React render).

**Step 2: Register in `src/engine/index.js`**: `import { init as modesOnlineBattle } from './modes/online-battle.js';`
and append `modesOnlineBattle` as the **last** entry of `STARTUP`.

**Step 3:** `npm run lint && npm run build`.

**Step 4: Commit (with Task 5)**

```bash
git add src/engine/modes/online-battle.js src/engine/modes/duel.js src/engine/state/saves.js src/engine/index.js
git commit -m "Run the Duel between two phones: send each turn's steps and state, show the opponent's, handle clocks, forfeits and reconnection"
```

---

### Task 7: Camp › En ligne tab

**Files:**
- Create: `src/screens/camp/tabs/Online.jsx`, `src/screens/camp/camp-online.css`
- Modify: `src/screens/camp/Camp.jsx` (`TAB_LIST`), `src/styles/index.css` (import `camp-online.css` with
  `layer(screens)`, next to `camp-duel.css`)

**Step 1: Write `Online.jsx`**

```jsx
import { useEffect } from 'react';
import { ONLINE, onlineConnect } from '../../../engine/modes/online-battle.js';
import { squad } from '../../../engine/team/team.js';
import { POKEMON } from '../../../engine/pokemon/pokemon.js';
import Button from '../../../components/Button.jsx';
import CardHeader from '../../../components/CardHeader.jsx';

const STATUS = {
  off: 'Connexion…',
  connecting: 'Connexion…',
  waking: 'Réveil du serveur… (jusqu’à 30 secondes)',
  lost: 'Connexion perdue. Nouvelle tentative…',
};

export default function Online() {
  useEffect(() => onlineConnect(), []);
  const team = squad.slice(0, 4);
  return (
    <section className="card camp-online">
      <CardHeader title="Combats en ligne" sub="Affrontez un autre dresseur avec votre équipe actuelle." />
      <p className="camp-online-team">
        {team.length ? `Votre équipe : ${team.map(id => POKEMON[id].n).join(', ')}` : 'Composez d’abord une équipe.'}
      </p>
      {ONLINE.status !== 'on' ? (
        <p className="camp-online-status" role="status">
          {STATUS[ONLINE.status]}{' '}
          {ONLINE.status === 'lost' ? (
            <Button size="small" data-online="retry">
              Réessayer
            </Button>
          ) : null}
        </p>
      ) : null}
      {ONLINE.incoming ? (
        <div className="camp-online-challenge" role="alert">
          <b>{ONLINE.incoming.name} vous défie !</b>
          <Button size="small" variant="primary" data-online="accept" disabled={!team.length}>
            Accepter
          </Button>
          <Button size="small" data-online="decline">
            Refuser
          </Button>
        </div>
      ) : null}
      {ONLINE.outgoing ? (
        <div className="camp-online-challenge">
          <span>En attente de la réponse de {ONLINE.outgoing.name}…</span>
          <Button size="small" data-online="cancel">
            Annuler
          </Button>
        </div>
      ) : null}
      {ONLINE.status === 'on' ? (
        ONLINE.players.length ? (
          <ul className="camp-online-list">
            {ONLINE.players.map(p => (
              <li key={p.id} className="camp-online-player">
                <span className="camp-online-name">{p.name}</span>
                {p.busy ? (
                  <em className="camp-online-busy">en combat</em>
                ) : (
                  <Button
                    size="small"
                    variant="primary"
                    data-online-challenge={p.id}
                    disabled={!team.length || !!ONLINE.outgoing}
                  >
                    Défier
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="camp-online-empty">Personne d’autre n’est en ligne pour le moment.</p>
        )
      ) : null}
    </section>
  );
}
```

Check `CardHeader`'s and `Button`'s real props in `src/components/` and in `tabs/Duel.jsx`, and adapt (e.g. if
`Button` does not forward `data-*` or `disabled`, use the pattern Duel.jsx uses).

**Step 2:** Add `online: Online` to `TAB_LIST` in `Camp.jsx` and import it.

**Step 3: Write `camp-online.css`** (layer `screens`). Use `--space-*` and semantic tokens only:

```css
.camp-online-team,
.camp-online-status,
.camp-online-empty {
  margin: 0 0 var(--space-12);
  color: var(--color-text-muted);
}

.camp-online-challenge {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8);
  margin-bottom: var(--space-12);
  padding: var(--space-12);
  border-radius: var(--radius-card, 12px);
  background: var(--surface-plate);
}

.camp-online-list {
  display: grid;
  gap: var(--space-8);
  margin: 0;
  padding: 0;
  list-style: none;
}

.camp-online-player {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-12);
  min-height: 44px;
  padding: var(--space-4) var(--space-12);
  border-radius: var(--radius-card, 12px);
  background: var(--surface-plate);
}

.camp-online-name {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.camp-online-busy {
  color: var(--color-text-muted);
}
```

Check the token names exist in `src/styles/theme/colors.css` / `surfaces.css` (`--color-text-muted`,
`--surface-plate`, a radius token) and use the real ones.

**Step 4:** `npm run lint && npm run build`.

**Step 5: Commit**

```bash
git add src/screens/camp src/styles/index.css
git commit -m "Add the Camp › En ligne tab with the list of online players and challenges"
```

---

### Task 8: Battle footer while the opponent plays, and the turn clock

**Files:**
- Modify: `src/screens/combat/battle/Footer.jsx` (after the « local duel (v4.33) » block in `bar()`)
- Create: `src/screens/combat/battle/battle-online-clock.css` (import in `styles/index.css`, `layer(screens)`, next to
  the other battle files)

**Step 1:** In `bar()`, after the duel block:

```jsx
  // online battle: the opponent's turn, or a pause while they reconnect
  const o = onlineFooter();
  if (o) {
    button = o.button;
    phase = o.phase;
    disabled = true;
  }
```

Import `onlineFooter` and `ONLINE` from `../../../engine/modes/online-battle.js`. Also replace the duel block's
`D.j === 1 ? \`Passer à ${D.names[1]}\` : 'Fin de la manche'` with `'Fin du tour'` when `battle.online`.

**Step 2: Clock bar.** In the `Footer` component's JSX, when `battle.online && ONLINE.clock && !battle.over`, render
`<div className="battle-online-clock" key={ONLINE.clock.end} style={{ '--clock-ms': `${ONLINE.clock.end - Date.now()}ms` }}>
<i /></div>` (the `key` restarts the CSS animation on each `clock` message). Add class `is-mine` when
`ONLINE.clock.j === ONLINE.match?.me`.

```css
.battle-online-clock {
  height: 4px;
  overflow: hidden;
  border-radius: 2px;
  background: var(--surface-plate);
}

.battle-online-clock i {
  display: block;
  height: 100%;
  background: var(--color-accent);
  transform-origin: left;
  animation: battle-online-clock var(--clock-ms) linear forwards;
}

.battle-online-clock.is-mine i {
  animation-name: battle-online-clock, battle-online-clock-late;
  animation-duration: var(--clock-ms), var(--clock-ms);
  animation-timing-function: linear, steps(1, end);
}

@keyframes battle-online-clock {
  to {
    transform: scaleX(0);
  }
}

@keyframes battle-online-clock-late {
  85% {
    background: var(--color-danger);
  }
}
```

Reduced motion: the bar must still shrink (it is information, not decoration); check
`src/styles/accessibility/` does not kill it, and add an exception there if needed.

**Step 3:** `npm run lint && npm run build`.

**Step 4: Commit**

```bash
git add src/screens/combat/battle src/styles/index.css
git commit -m "Show whose turn it is and the turn clock in online battles"
```

---

### Task 9: End-to-end check in two browser tabs

No code unless a check fails.

**Step 1:** Start the server: `cd server && npm start` (in the background: Bash `run_in_background`). Start the game:
`preview_start` name `game`.

**Step 2:** Open two tabs on `http://localhost:5173`. The second tab shares `localStorage`, so give it its own player:
in tab 2 run `localStorage.setItem('onlineId', JSON.stringify('secondtab01'))` and change the trainer name, then reload.
Make sure both have a team.

**Step 3:** In both: Camp › En ligne. Check each lists the other; challenge from tab 1, accept in tab 2, both land in
the battle.

**Step 4:** Play three rounds. Check in the passive tab: moves animate, and HP and positions match the active tab.
`battle` is a module export, so to compare, temporarily add `window.__b = battle` in `showTurn` and `sendTurn`, compare
`JSON.stringify(__b.units.map(u => [u.uid, u.hp, u.pos]))` in both tabs with `javascript_tool`, then remove the line.
Check taps and panel buttons do nothing during the opponent's turn, and the clock bar runs.

**Step 5:** Let a turn time out (or start the server with `turnMs` shortened by editing `startServer()` defaults
locally, not committed): the turn passes. Reload the passive tab mid-battle: it comes back into the battle within a few
seconds. Forfeit from one tab: both see the result; « Rejouer » / « Changer d’équipe » return to Camp › En ligne.

**Step 6:** Measure a turn message size in the network panel (`read_network_requests` or log
`JSON.stringify(msg).length` temporarily). If a turn with 4 Pokémon exceeds ~500 KB, drop `steps[i].s` for steps whose
`ev` has no movement and say so in the report; the server's limit is 1 MB.

**Step 7:** Check at 375 px wide (`resize_window` preset `mobile`): the lobby rows fit, buttons are ≥ 40 px tall, no
horizontal scroll, the clock bar sits above the footer.

**Step 8:** `npm run lint` clean, `npm run build` succeeds, `cd server && npm test` prints `smoke: ok`.

---

### Task 10: Release notes

**Files:**
- Modify: `package.json` (version → `4.79.0`), `README.md` (« Release notes »), `src/engine/ui/whats-new.js`

**Step 1:** Add `### Nouveautés v4.79 : combats en ligne` at the top of the release notes, in French with French
typography: the « En ligne » tab in Camp, challenges, your current team, a 60 s turn clock, 1 minute to reconnect, no
rewards. Add the matching « Nouveau » card in `whats-new.js` following the existing entries' shape.

**Step 2:** `npm run lint && npm run build`.

**Step 3: Commit**

```bash
git add package.json README.md src/engine/ui/whats-new.js
git commit -m "Announce online battles in the release notes and the in-game news card"
```

Do not push: every push to `main` redeploys, and the first deploy of the Blueprint creates the new Render service
(free plan). Ask the user before merging or pushing.
