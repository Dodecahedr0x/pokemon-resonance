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
import { currentScreen, goTo } from '../core/navigation.js';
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
  if (ONLINE.match) {
    return;
  }
  clearTimeout(retryTimer); // also stops the retries after a lost connection
  clearTimeout(wakeTimer);
  if (socket) {
    const ws = socket;
    socket = null;
    ws.close();
  }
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
    if (ONLINE.match) {
      return; // a crossing challenge ends just before its match starts
    }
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
    replay = replay.then(() => onResume(m)); // after any turn still being shown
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
  if (!ONLINE.match || !battle || !battle.online || battle.over) {
    return;
  }
  // same turn count: this phone's state is current; otherwise (a turn delivered while away) take the server's
  const sameBattle = turnNo === m.n;
  turnNo = m.n;
  if (m.state && !sameBattle) {
    adopt(m.state);
    buildBoard();
    renderAll();
    if (battle.over) {
      finish();
      return;
    }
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
    if ((currentScreen !== 'camp' || SCREEN_STATE.campTab !== 'online') && !ONLINE.match) {
      onlineDisconnect();
    }
  });
}
