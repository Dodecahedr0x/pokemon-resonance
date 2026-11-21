import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../index.js';

const T = { turnMs: 300, reconnectMs: 300, challengeMs: 300, maxTimeouts: 3, pingMs: 100, maxPerIp: 100, graceMs: 50 };

function client(url, id, name, v = 'test', wsOptions = {}) {
  const ws = new WebSocket(url, wsOptions);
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
      const timer = setTimeout(() => reject(new Error(`${name}: no "${t}" message`)), 2000);
      waiters.push({
        t,
        resolve: m => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  const send = m => ws.send(JSON.stringify(m));
  const open = new Promise(r => ws.on('open', r)).then(() => send({ t: 'hello', id, name, v }));
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name}: socket not closed`)), 2000);
    ws.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  closed.catch(() => {}); // only awaited by some cases
  return { ws, next, send, open, closed, inbox };
}

const TEAM = [['salameche', 0, 0, 0, 0]];
const wait = ms => new Promise(r => setTimeout(r, ms));
const lastLobby = cl => cl.inbox.filter(m => m.t === 'lobby').pop();
// Public id of a player as `viewer` sees it in the lobby.
const pidOf = (viewer, name) => lastLobby(viewer).players.find(p => p.name === name).id;

const server = await startServer({ port: 0, ...T });
const url = `ws://localhost:${server.port}`;

// lobby: each sees the other, not other versions
const a = client(url, 'aaaaaa', 'Alice');
const b = client(url, 'bbbbbb', 'Bob');
const c = client(url, 'cccccc', 'Carl', 'other');
await Promise.all([a.open, b.open, c.open]);
await wait(50);
assert.deepEqual(
  lastLobby(a).players.map(p => p.name),
  ['Bob']
);
assert.deepEqual(lastLobby(c).players, []);

// the lobby shows public ids only, and a private id cannot be used as a target
const A = pidOf(b, 'Alice');
const B = pidOf(a, 'Bob');
assert.notEqual(A, 'aaaaaa');
assert.notEqual(B, 'bbbbbb');
a.send({ t: 'challenge', to: 'bbbbbb', team: TEAM });
assert.equal((await a.next('error')).msg, 'Ce dresseur n’est plus disponible.');

// an oversized frame closes that socket without taking the server down
const big = client(url, 'dddddd', 'Dan');
await big.open;
big.ws.send('x'.repeat((1 << 20) + 16));
await big.closed;
const late = client(url, 'eeeeee', 'Eve');
await late.open;
assert.ok((await late.next('lobby')).players.some(p => p.name === 'Alice'));
late.ws.close();
await late.closed;

// challenge expires
a.send({ t: 'challenge', to: B, team: TEAM });
const ch = await b.next('challenged');
assert.equal(ch.name, 'Alice');
assert.equal(ch.from, A);
assert.equal((await a.next('challengeEnd')).reason, 'expired');
assert.equal((await b.next('challengeEnd')).reason, 'cancelled');

// declined; a second challenge while one is pending is refused with the challenger's message
a.send({ t: 'challenge', to: B, team: TEAM });
await b.next('challenged');
a.send({ t: 'challenge', to: B, team: TEAM });
assert.equal((await a.next('error')).msg, 'Vous avez déjà un défi en attente.');
b.send({ t: 'answer', from: A, ok: false });
assert.equal((await a.next('challengeEnd')).reason, 'declined');
assert.equal((await b.next('challengeEnd')).reason, 'declined');

// a challenger who disconnects does not leave a ghost challenge
const d = client(url, 'dddddd', 'Dan');
await d.open;
await wait(50);
d.send({ t: 'challenge', to: pidOf(d, 'Bob'), team: TEAM });
await b.next('challenged');
d.ws.close();
assert.equal((await b.next('challengeEnd')).reason, 'gone');

// a second hello with another id on the same socket replaces the first player
const f = client(url, 'ffffff', 'Fay');
await f.open;
f.send({ t: 'hello', id: 'gggggg', name: 'Gus', v: 'test' });
await wait(50);
const names = lastLobby(a).players.map(p => p.name);
assert.ok(names.includes('Gus') && !names.includes('Fay'));
f.ws.close();
await f.closed;

// crossing challenges: A → B and E → A; when B accepts, E's challenge ends
const e = client(url, 'eeeeee', 'Eve');
await e.open;
await wait(50);
a.send({ t: 'challenge', to: B, team: TEAM });
await b.next('challenged');
e.send({ t: 'challenge', to: pidOf(e, 'Alice'), team: TEAM });
await a.next('challenged');

// accepted: both get start with opposite seats and both teams
b.send({ t: 'answer', from: A, ok: true, team: TEAM });
const [sa, sb] = await Promise.all([a.next('start'), b.next('start')]);
assert.equal((await e.next('challengeEnd')).reason, 'gone');
assert.equal((await a.next('challengeEnd')).reason, 'gone');
assert.equal(sa.me + sb.me, 3);
assert.equal(sa.teams.length, 2);
const [p1, p2] = sa.me === 1 ? [a, b] : [b, a];
const p2Id = p2 === a ? 'aaaaaa' : 'bbbbbb';
await Promise.all([p1.next('clock'), p2.next('clock')]);

// a turn is relayed; out-of-order turns are refused
p2.send({ t: 'turn', n: 0, steps: [], state: { x: 1 }, final: false });
await wait(50);
assert.equal(
  p1.inbox.some(m => m.t === 'turn'),
  false
);
p1.send({ t: 'turn', n: 0, steps: [{ s: { x: 0 }, ev: [] }], state: { x: 1 }, final: false });
const relayed = await p2.next('turn');
assert.deepEqual(relayed.state, { x: 1 });
assert.equal((await p2.next('clock')).j, 2);

// timeout goes to the active player
await p2.next('timeout');
p2.send({ t: 'turn', n: 1, steps: [], state: { x: 2 }, final: false });
assert.deepEqual((await p1.next('turn')).state, { x: 2 });

// disconnect: the match pauses; a turn sent meanwhile is kept, without starting a clock
p2.ws.close();
assert.ok((await p1.next('paused')).ms > 0);
const clocksBefore = p1.inbox.filter(m => m.t === 'clock').length;
p1.send({ t: 'turn', n: 2, steps: [], state: { x: 3 }, final: false });
await wait(50);
assert.equal(p1.inbox.filter(m => m.t === 'clock').length, clocksBefore);

// reconnect within the delay: resume with the last accepted state, the reconnecting player to play
const p2b = client(url, p2Id, 'Again');
await p2b.open;
await p2b.next('start');
const r = await p2b.next('resume');
assert.deepEqual(r.state, { x: 3 });
assert.equal(r.n, 3);
assert.equal(r.j, 2);
await p1.next('resumed');
p2b.send({ t: 'turn', n: 3, steps: [], state: { x: 4 }, final: false });
assert.deepEqual((await p1.next('turn')).state, { x: 4 });

// forfeit ends the match for both
p2b.send({ t: 'forfeit' });
const [o1, o2] = await Promise.all([p1.next('over'), p2b.next('over')]);
assert.equal(o1.winner, 1);
assert.equal(o2.reason, 'forfeit');

// disconnect without coming back: the other player wins
await wait(50);
p1.send({ t: 'challenge', to: pidOf(p1, 'Again'), team: TEAM });
const ch2 = await p2b.next('challenged');
p2b.send({ t: 'answer', from: ch2.from, ok: true, team: TEAM });
const s2 = await p1.next('start');
p2b.ws.close();
const o3 = await p1.next('over');
assert.equal(o3.reason, 'disconnect');
assert.equal(o3.winner, s2.me);

// coming back after the match ended: the missed `over` (match id, last state) arrives before the lobby, once
const back = client(url, p2Id, 'Again');
await back.open;
await wait(50);
const kinds = back.inbox.map(m => m.t);
assert.ok(kinds.indexOf('over') >= 0 && kinds.indexOf('over') < kinds.indexOf('lobby'));
assert.equal(kinds.includes('start'), false);
const o4 = back.inbox.find(m => m.t === 'over');
assert.equal(o4.reason, 'disconnect');
assert.equal(o4.winner, s2.me);
assert.equal(o4.match, s2.match);
assert.ok('state' in o4);
back.ws.close();
await back.closed;
const again = client(url, p2Id, 'Again');
await again.open;
await again.next('lobby');
assert.equal(
  again.inbox.some(m => m.t === 'over'),
  false
);
again.ws.close();
await again.closed;

// timeouts: a player who only ever answers `timeout` with a turn still loses after three
const xan = client(url, 'xxxxxx', 'Xan');
const yul = client(url, 'yyyyyy', 'Yul');
await Promise.all([xan.open, yul.open]);
await wait(50);
xan.send({ t: 'challenge', to: pidOf(xan, 'Yul'), team: TEAM });
const chY = await yul.next('challenged');
yul.send({ t: 'answer', from: chY.from, ok: true, team: TEAM });
await Promise.all([xan.next('start'), yul.next('start')]);
let turnN = 0;
[xan, yul].forEach(cl =>
  cl.ws.on('message', raw => {
    if (JSON.parse(raw).t === 'timeout') {
      cl.send({ t: 'turn', n: turnN++, steps: [], state: null, final: false, timeout: true });
    }
  })
);
const ox = await xan.next('over');
assert.equal(ox.reason, 'timeouts');
assert.equal(turnN, 4); // each seat answered twice; the first seat's third timeout ends the match
xan.ws.close();
yul.ws.close();

// heartbeat: a socket that never answers pings is terminated
const mute = client(url, 'hhhhhh', 'Mute', 'test', { autoPong: false });
await mute.open;
await mute.closed;

[a, b, c, d, e, p2b].forEach(x => x.ws.close());
await server.close();

// limits: sockets per client address, then players in the lobby
const FULL = 'Le salon est plein, réessayez plus tard.';
const small = await startServer({ port: 0, ...T, maxPerIp: 2, maxPlayers: 300 });
const smallUrl = `ws://localhost:${small.port}`;
const ip1 = client(smallUrl, 'iiiiii', 'Ivy');
const ip2 = client(smallUrl, 'jjjjjj', 'Jon');
await Promise.all([ip1.open, ip2.open]);
const ip3 = client(smallUrl, 'kkkkkk', 'Kim');
assert.equal((await ip3.next('error')).msg, FULL);
await ip3.closed;
ip1.ws.close();
await ip1.closed;
await wait(50);
const ip4 = client(smallUrl, 'llllll', 'Lea'); // a slot freed by a closed socket is usable again
await ip4.open;
assert.ok(await ip4.next('lobby'));
[ip2, ip4].forEach(x => x.ws.close());
await small.close();

const tiny = await startServer({ port: 0, ...T, maxPlayers: 1 });
const tinyUrl = `ws://localhost:${tiny.port}`;
const only = client(tinyUrl, 'mmmmmm', 'Max');
await only.open;
await only.next('lobby');
const extra = client(tinyUrl, 'nnnnnn', 'Ned');
assert.equal((await extra.next('error')).msg, FULL);
await extra.closed;
only.ws.close();
await tiny.close();
console.warn('smoke: ok');
