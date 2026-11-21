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
assert.deepEqual(
  lastLobby(a).players.map(p => p.name),
  ['Bob']
);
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
