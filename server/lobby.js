import { randomBytes } from 'node:crypto';

const NAME_MAX = 16;
const ID_RE = /^[a-z0-9]{6,24}$/;
const TERRAINS = ['arene', 'gue', 'roche', 'herbes', 'stade'];
const RATE_PER_SECOND = 20;
const MIN_RESUME_MS = 10000;
// A turn this soon after its deadline was already on its way: it is not an answer to the timeout.
const LATE_TURN_GRACE_MS = 2000;
const FULL = 'Le salon est plein, réessayez plus tard.';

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

const validId = id => typeof id === 'string' && ID_RE.test(id);

export function createLobby(options = {}) {
  const T = {
    turnMs: 60000,
    reconnectMs: 60000,
    challengeMs: 30000,
    maxTimeouts: 3,
    pingMs: 25000,
    missedOverMs: 600000,
    maxPerIp: 4,
    maxPlayers: 300,
    ...options,
  };
  // The hello id is private (it proves who reconnects); other clients only ever see the public pid.
  const players = new Map(); // id → { id, pid, name, v, ws, match, challenge }
  const byPid = new Map(); // pid → same record
  const sockets = new Set();
  let nextMatch = 1;
  const allMatches = new Set();
  const perIp = new Map(); // client address → open sockets
  // A match that ended while a player was away: their `over`, kept for their next hello (by private id).
  const missedOver = new Map(); // id → { msg, timer }

  const send = (p, msg) => {
    if (p && p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify(msg));
    }
  };

  function newPid() {
    let pid;
    do {
      pid = randomBytes(6).toString('hex');
    } while (byPid.has(pid));
    return pid;
  }

  function removePlayer(p) {
    players.delete(p.id);
    byPid.delete(p.pid);
  }

  function broadcastLobby() {
    for (const p of players.values()) {
      if (!p.ws) {
        continue;
      }
      const list = [...players.values()]
        .filter(o => o !== p && o.ws && o.v === p.v)
        .map(o => ({ id: o.pid, name: o.name, busy: !!o.match }));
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
      const targetReason = reason === 'declined' || reason === 'gone' ? reason : 'cancelled';
      send(target, { t: 'challengeEnd', reason: targetReason, name: p.name });
    }
  }

  // Ends every pending challenge to this player (theirs is handled separately).
  function clearChallengesTo(p) {
    for (const o of players.values()) {
      if (o.challenge && o.challenge.to === p.id) {
        clearChallenge(o, 'gone');
      }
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
    m.timedOut = j; // the turn this seat sends next answers the timeout: it does not reset the count
    m.timedOutAt = Date.now();
    send(bySeat(m, j), { t: 'timeout' });
    startClock(m); // fallback if the phone never answers
  }

  const startMessage = (m, me) => ({
    t: 'start',
    match: m.id,
    me,
    names: m.names,
    teams: m.teams,
    terrain: m.terrain,
  });

  function startMatch(a, teamA, b, teamB) {
    [a, b].forEach(p => {
      clearChallenge(p, 'cancelled');
      clearChallengesTo(p);
    });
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
      timedOut: 0, // seat whose turn timed out, until it sends that turn
      timedOutAt: 0,
      timer: null,
      dropTimer: null,
      dropped: null, // private id of the player the match is waiting for
      paused: null, // turn time left when the pause started
      deadline: 0,
    };
    allMatches.add(m);
    p1.match = m;
    p2.match = m;
    [p1, p2].forEach((p, i) => send(p, startMessage(m, i + 1)));
    startClock(m);
    broadcastLobby();
  }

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
        clearMissedOver(id);
        missedOver.set(id, {
          msg: { t: 'over', winner, reason, match: m.id, state: m.state },
          timer: setTimeout(() => missedOver.delete(id), T.missedOverMs),
        });
        removePlayer(p);
      }
    });
    broadcastLobby();
  }

  function clearMissedOver(id) {
    const x = missedOver.get(id);
    if (x) {
      clearTimeout(x.timer);
      missedOver.delete(id);
    }
    return x;
  }

  function onTurn(p, msg) {
    const m = p.match;
    if (!m || seatOf(m, p) !== m.j || msg.n !== m.n || !Array.isArray(msg.steps)) {
      return;
    }
    m.n++;
    m.state = msg.state ?? null;
    // An answer to `timeout` (flagged by the phone, or arriving well after it) keeps the count; a turn that was
    // already on its way when the clock ran out is a turn played in time.
    const answered = m.timedOut === m.j && (msg.timeout === true || Date.now() - m.timedOutAt >= LATE_TURN_GRACE_MS);
    m.timedOut = 0;
    if (!answered) {
      m.timeouts[m.j - 1] = 0;
    }
    send(bySeat(m, 3 - m.j), { t: 'turn', n: msg.n, steps: msg.steps, state: m.state, final: !!msg.final });
    if (msg.final) {
      endMatch(m, null, 'done');
      return;
    }
    m.j = 3 - m.j;
    if (m.dropTimer) {
      // The opponent is reconnecting and is now the active seat: give them a full turn once they are back.
      m.paused = T.turnMs;
      return;
    }
    startClock(m);
  }

  function onChallenge(p, msg) {
    const target = byPid.get(msg.to);
    if (!target || target === p || !target.ws || target.v !== p.v || target.match || p.match || !validTeam(msg.team)) {
      send(p, { t: 'error', msg: 'Ce dresseur n’est plus disponible.' });
      return;
    }
    if (p.challenge) {
      send(p, { t: 'error', msg: 'Vous avez déjà un défi en attente.' });
      return;
    }
    if ([...players.values()].some(o => o.challenge && o.challenge.to === target.id)) {
      send(p, { t: 'error', msg: 'Ce dresseur a déjà un défi en attente.' });
      return;
    }
    p.challenge = {
      to: target.id,
      team: msg.team,
      timer: setTimeout(() => clearChallenge(p, 'expired'), T.challengeMs),
    };
    send(target, { t: 'challenged', from: p.pid, name: p.name });
  }

  function onAnswer(p, msg) {
    const from = byPid.get(msg.from);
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
    let p = players.get(msg.id);
    const previousWs = p ? p.ws : null;
    if (previousWs && previousWs !== ws) {
      previousWs.close(4000, 'replaced');
    }
    if (!p) {
      p = { id: msg.id, pid: newPid(), match: null, challenge: null };
      players.set(p.id, p);
      byPid.set(p.pid, p);
    }
    Object.assign(p, { ws, name: cleanName(msg.name), v: String(msg.v || '').slice(0, 20) });
    if (p.match && previousWs !== ws) {
      resume(p);
    }
    const missed = clearMissedOver(p.id);
    if (missed) {
      send(p, missed.msg); // before the lobby: the phone ends the match it still shows
    }
    broadcastLobby();
    return p;
  }

  function resume(p) {
    const m = p.match;
    const me = seatOf(m, p);
    send(p, startMessage(m, me));
    send(p, { t: 'resume', state: m.state, n: m.n, j: m.j });
    if (m.dropped === p.id) {
      clearTimeout(m.dropTimer);
      m.dropTimer = null;
      m.dropped = null;
      send(bySeat(m, 3 - me), { t: 'resumed' });
      startClock(m, Math.max(MIN_RESUME_MS, m.paused));
      m.paused = null;
    } else if (!m.dropTimer) {
      // Socket replaced without a drop: the clock keeps its remaining time.
      startClock(m, Math.max(MIN_RESUME_MS, m.deadline - Date.now()));
    }
  }

  function dropped(p) {
    p.ws = null;
    clearChallenge(p, 'gone');
    clearChallengesTo(p);
    const m = p.match;
    if (!m) {
      removePlayer(p);
      broadcastLobby();
      return;
    }
    if (m.dropTimer) {
      endMatch(m, 0, 'abandon'); // both gone
      return;
    }
    clearTimeout(m.timer);
    m.paused = Math.max(0, m.deadline - Date.now());
    m.dropped = p.id;
    const other = 3 - seatOf(m, p);
    send(bySeat(m, other), { t: 'paused', ms: T.reconnectMs });
    m.dropTimer = setTimeout(() => endMatch(m, other, 'disconnect'), T.reconnectMs);
    broadcastLobby();
  }

  /** Refuses a socket with the « salon plein » message. */
  function refuse(ws) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ t: 'error', msg: FULL }));
    }
    ws.close(1013, 'full');
  }

  function connect(ws, ip = '') {
    // Oversized or malformed frames emit 'error' (then 'close'); without a listener they would crash the process.
    ws.on('error', () => {});
    const open = perIp.get(ip) || 0;
    if (open >= T.maxPerIp) {
      refuse(ws);
      return;
    }
    perIp.set(ip, open + 1);
    ws.on('close', () => {
      const n = (perIp.get(ip) || 1) - 1;
      if (n > 0) {
        perIp.set(ip, n);
      } else {
        perIp.delete(ip);
      }
    });
    sockets.add(ws);
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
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
        const valid = validId(msg.id);
        if (me && me.ws === ws && (!valid || me.id !== msg.id)) {
          dropped(me);
        }
        if (!valid) {
          me = null;
          ws.close(1008, 'id');
          return;
        }
        if (!players.has(msg.id) && players.size >= T.maxPlayers) {
          me = null;
          refuse(ws);
          return;
        }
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
      sockets.delete(ws);
      if (me && me.ws === ws) {
        dropped(me);
      }
    });
  }

  // Heartbeat: a socket that did not answer the previous ping is dead (phone asleep, network gone).
  const heartbeat =
    T.pingMs > 0
      ? setInterval(() => {
          sockets.forEach(ws => {
            if (!ws.isAlive) {
              ws.terminate();
              return;
            }
            ws.isAlive = false;
            ws.ping();
          });
        }, T.pingMs)
      : null;

  function stop() {
    clearInterval(heartbeat);
    allMatches.forEach(m => {
      clearTimeout(m.timer);
      clearTimeout(m.dropTimer);
    });
    players.forEach(p => p.challenge && clearTimeout(p.challenge.timer));
    missedOver.forEach(x => clearTimeout(x.timer));
  }

  return { connect, stop };
}
