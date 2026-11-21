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
    p.challenge = {
      to: target.id,
      team: msg.team,
      timer: setTimeout(() => clearChallenge(p, 'expired'), T.challengeMs),
    };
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
