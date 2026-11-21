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
import { NEWS_ENTRIES } from '../ui/whats-new.js';
import { refreshBattle } from '../../screens/combat/battle/battleStore.js';
import { CAMP_TABS, renderCampPage } from './camp-challenges.js';
import { duelPassTurn, duelScene, ofName } from './duel.js';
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
  paused: null, // { end, s }
};

let socket = null,
  retry = 0,
  retryTimer = null,
  wakeTimer = null,
  recording = false,
  steps = [],
  turnNo = 0,
  replay = Promise.resolve(),
  warnTimer = null,
  pending = null, // last turn or forfeit sent: resent if the server never got it (see onResume)
  endSent = null, // match whose end (last turn or forfeit) this phone already sent
  helloPending = false, // reconnected during a match: neither `start` nor `over` came yet
  leftMatch = null, // match left (result closed) while its last turn or forfeit was still unsent
  challengeSentAt = 0,
  answeringTimeout = false, // the turn being passed answers the server's `timeout` (it keeps the count)
  privateId = '';

// Above this many bytes, a turn drops its intermediate states (the server refuses frames over 1 MiB).
const TURN_MAX_BYTES = 700000;
// After a page reload during a match: how long to try to rejoin it (server reconnect window + margin).
const REJOIN_MS = 90000;
// A tap on « Annuler » this soon after « Défier » is the same double tap (the button takes its place).
const CANCEL_GUARD_MS = 800;

export const onlineSeat = () => (ONLINE.match ? ONLINE.match.me : 0);
const myTurn = () => !!(battle && battle.online && ONLINE.match && battle.duel433.j === ONLINE.match.me);
/** Online and the opponent is playing (you can still forfeit). */
export const onlineWaiting = () => !!(battle && battle.online && !myTurn());
// A match on this phone, or one left by a page reload (rejoined at startup).
const inMatch = () => !!(ONLINE.match || readLS('onlineMatch', ''));
const validState = x => !!(x && typeof x === 'object' && Array.isArray(x.units) && x.duel433);

/** The private id, read once per tab: another tab rewriting it must not make this one switch mid-session. */
function playerId() {
  if (privateId) {
    return privateId;
  }
  let id = readLS('onlineId', '');
  if (!/^[a-z0-9]{6,24}$/.test(id)) {
    id = (Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/[^a-z0-9]/g, '').slice(0, 16);
    writeLS('onlineId', id);
  }
  privateId = id;
  return id;
}

const opponentName = () => (ONLINE.match ? ONLINE.match.names[2 - ONLINE.match.me] : '');
/** The opponent's name during an online battle, or '' (battle panel). */
export const onlineOpponent = () => (onlineWaiting() ? opponentName() : '');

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
    const match = ONLINE.match ? ONLINE.match.id : readLS('onlineMatch', '');
    helloPending = !!match;
    send({
      t: 'hello',
      id: playerId(),
      name: PROFILE.name || 'Dresseur',
      v: ONLINE_VERSION,
      match: match || undefined,
    });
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
  ws.onclose = e => {
    if (socket !== ws) {
      return;
    }
    socket = null;
    ONLINE.players = [];
    ONLINE.incoming = null;
    ONLINE.outgoing = null;
    ONLINE.status = 'lost';
    refresh();
    if (e.code === 4000) {
      return; // replaced by this player's other tab or phone: « Réessayer » takes it back
    }
    if (inMatch() || SCREEN_STATE.campTab === 'online') {
      retryTimer = setTimeout(onlineConnect, Math.min(10000, 1000 * 2 ** retry++));
    }
  };
}

export function onlineDisconnect() {
  if (inMatch()) {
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

/** Runs a match message after the previous ones; an error is logged and the phone resyncs. */
function queue(f, m) {
  replay = replay
    .then(() => f(m))
    .catch(err => {
      console.error('[Resonance] online battle', err);
      resync(m);
    });
}

/* ---------- what the other phone sends is data, never markup ---------- */

const CLEAN_DEPTH = 24;

/** A copy with no `<` or `>` in any string or key (the log and the board render engine HTML), depth capped. */
function clean(x, depth = 0) {
  if (typeof x === 'string') {
    return x.replace(/[<>]/g, '');
  }
  if (typeof x === 'number' || typeof x === 'boolean' || x === null) {
    return x;
  }
  if (typeof x !== 'object' || depth > CLEAN_DEPTH) {
    return null;
  }
  if (Array.isArray(x)) {
    return x.map(v => clean(v, depth + 1));
  }
  const o = {};
  for (const k of Object.keys(x)) {
    if (k !== '__proto__') {
      o[k.replace(/[<>]/g, '')] = clean(x[k], depth + 1);
    }
  }
  return o;
}

const cleanEvents = ev =>
  Array.isArray(ev) ? ev.filter(e => e && typeof e === 'object' && typeof e.e === 'string').map(e => clean(e)) : [];

/** turn / resume / over: their states and events, cleaned before anything reads them. */
function cleanMatchMessage(m) {
  const out = { ...m, state: clean(m.state) };
  if (m.t === 'turn') {
    out.steps = (Array.isArray(m.steps) ? m.steps : []).map(st => ({
      s: st && st.s ? clean(st.s) : null,
      ev: cleanEvents(st && st.ev),
    }));
  }
  return out;
}

function onMessage(m) {
  if (m.t === 'turn' || m.t === 'resume' || m.t === 'over') {
    m = cleanMatchMessage(m);
  }
  if (m.t === 'start' || m.t === 'over') {
    helloPending = false;
  }
  if (m.t === 'lobby') {
    ONLINE.players = Array.isArray(m.players) ? m.players : [];
    if (helloPending) {
      helloPending = false; // the server no longer knows this match
      writeLS('onlineMatch', '');
      if (ONLINE.match) {
        queue(endedWhileAway);
      } else if (currentScreen !== 'camp' || SCREEN_STATE.campTab !== 'online') {
        onlineDisconnect(); // only connected to rejoin that match
      }
    }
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
    pending = null; // the opponent played: the server had this phone's last turn
    queue(showTurn, m);
  } else if (m.t === 'resume') {
    queue(onResume, m); // after any turn still being shown
  } else if (m.t === 'clock') {
    onClock(m);
  } else if (m.t === 'timeout') {
    onTimeout();
  } else if (m.t === 'paused') {
    ONLINE.paused = { end: Date.now() + m.ms, s: Math.round(m.ms / 1000) };
    ONLINE.clock = null;
    if (battle && battle.online && !battle.over) {
      toast(`${opponentName()} a perdu la connexion : retour possible pendant ${ONLINE.paused.s} secondes.`);
    }
  } else if (m.t === 'resumed') {
    ONLINE.paused = null;
    if (battle && battle.online && !battle.over) {
      toast(`${opponentName()} est de retour.`);
    }
  } else if (m.t === 'over') {
    // after any turn still being shown: the final turn arrives just before `over`
    queue(onOver, m);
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
    challengeSentAt = Date.now();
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
  } else if (a === 'cancel' && ONLINE.outgoing && Date.now() - challengeSentAt > CANCEL_GUARD_MS) {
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
  if (m.match === leftMatch) {
    return; // left already: only its unsent end is still waiting for the server
  }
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
  writeLS('onlineMatch', m.match);
  pending = null;
  endSent = null;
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
        u.shiny = !!x[3]; // the team's, not this phone's collection
      }
    })
  );
}

function snapshot() {
  return JSON.parse(JSON.stringify(battle));
}

function onEvent(ev) {
  if (recording && battle && battle.online) {
    if (ui.undo && ui.undo.steps === undefined) {
      ui.undo.steps = steps.length; // an undone move takes its steps back (onUndo)
    }
    steps.push({ s: snapshot(), ev });
  }
}

function onUndo(U) {
  if (recording && U && U.steps !== undefined) {
    steps.length = Math.min(steps.length, U.steps);
  }
}

function sendTurn(final) {
  const msg = { t: 'turn', n: turnNo, steps, state: snapshot(), final, timeout: answeringTimeout };
  answeringTimeout = false;
  if (new TextEncoder().encode(JSON.stringify(msg)).length > TURN_MAX_BYTES) {
    msg.steps = steps.map(st => ({ ev: st.ev })); // the other phone plays the events on its current board
  }
  pending = msg;
  send(msg);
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
  if (!myTurn()) {
    return;
  }
  recording = true;
  steps = [];
  answeringTimeout = false;
  ui.busy = false;
  autoSel();
  renderAll();
  turnBanner('Manche ' + battle.round, 'À vous de jouer');
  vibrate(30);
}

/** Takes on a state received from the other phone; its display texts come from this phone's data. */
function adopt(state) {
  __set_battle(state);
  state.units.forEach(u => {
    if (u && POKEMON[u.id]) {
      u.n = POKEMON[u.id].n;
    }
  });
  if (ONLINE.match && state.duel433) {
    state.duel433.names = ONLINE.match.names.slice(0, 2); // cleaned by the server
  }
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
    if (validState(st.s)) {
      adopt(st.s);
      renderAll();
    }
    playEvent(st.ev || []);
    await wait(battleDelay(200, 380, 900));
  }
  if (!ONLINE.match || !battle || battle.over) {
    return;
  }
  if (!validState(m.state)) {
    throw new Error('online turn without a readable state'); // logged by queue()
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
  if (!ONLINE.match) {
    return;
  }
  if (pending) {
    if (pending.t === 'forfeit' || m.n === pending.n) {
      send(pending); // the server never got it: send it again and stay as we are
      return;
    }
    pending = null; // the server has it
  }
  if (!battle || !battle.online || battle.over) {
    return;
  }
  // same turn count: this phone's state is current; otherwise (a turn delivered while away) take the server's
  const sameBattle = turnNo === m.n;
  turnNo = m.n;
  if (validState(m.state) && !sameBattle) {
    adopt(m.state);
    recording = false;
    buildBoard();
    renderAll();
    if (battle.over) {
      finish();
      return;
    }
  }
  if (m.j === ONLINE.match.me && myTurn()) {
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
    answeringTimeout = true;
    duelPassTurn();
  }
}

function onBattleEnd() {
  if (!battle || !battle.online || !ONLINE.match || endSent === ONLINE.match.id) {
    return;
  }
  if (recording) {
    endSent = ONLINE.match.id;
    sendTurn(true);
  } else if (battle.forfeit === ONLINE.match.me) {
    endSent = ONLINE.match.id;
    pending = { t: 'forfeit' };
    send(pending);
  }
}

const OVER_TEXT = {
  timeouts: 'trois tours sans jouer',
  disconnect: 'déconnexion',
  forfeit: 'forfait',
};

/** The match is over on the server: forget it (the battle stays on screen until its result is shown). */
function closeMatch() {
  const M = ONLINE.match;
  ONLINE.match = null;
  leftMatch = null;
  ONLINE.clock = null;
  ONLINE.paused = null;
  recording = false;
  pending = null;
  clearTimeout(warnTimer);
  writeLS('onlineMatch', '');
  refresh();
  return M;
}

/** Ends the battle on screen. loser = the seat that lost (forfeit, disconnect, timeouts), or 0 when it
    was interrupted; reason = why (worded by duelUnder / duelTitle in modes/duel.js). */
function endBattle(loser, reason) {
  if (loser) {
    battle.forfeit = loser;
  }
  battle.onlineEnd = reason;
  battle.over = 'win';
  ui.busy = false;
  finish();
}

function onOver(m) {
  const M = closeMatch();
  if (!M && (currentScreen !== 'camp' || SCREEN_STATE.campTab !== 'online')) {
    onlineDisconnect(); // a match that ended while the page was closed: only connected to hear that
  }
  if (!M || !battle || !battle.online || battle.over) {
    return;
  }
  if (validState(m.state)) {
    // sent on reconnection after a match that ended meanwhile: its last state first
    adopt(m.state);
    buildBoard();
    renderAll();
    if (battle.over) {
      finish();
      return;
    }
  }
  if (m.winner === 1 || m.winner === 2) {
    toast(`Fin du combat : ${OVER_TEXT[m.reason] || 'abandon'}.`);
    endBattle(3 - m.winner, m.reason);
  } else if (m.winner === 0) {
    toast('Combat annulé : les deux dresseurs sont partis.');
    endBattle(0, 'abandon');
  }
}

function endedWhileAway() {
  if (!closeMatch() || !battle || !battle.online || battle.over) {
    return;
  }
  toast('Le combat s’est terminé pendant votre absence.');
  endBattle(0, 'abandon');
}

/** After an error while showing a message: take on its state if it has one, then carry on. */
function resync(m) {
  try {
    if (!battle || !battle.online) {
      return;
    }
    if (validState(m && m.state)) {
      adopt(m.state);
      if (m.t === 'turn' && Number.isInteger(m.n)) {
        turnNo = m.n + 1;
      } else if (m.t === 'resume' && Number.isInteger(m.n)) {
        turnNo = m.n;
      }
      buildBoard();
      renderAll();
    }
    if (battle.over) {
      finish();
    } else if (myTurn()) {
      recording = false;
      startMyTurn();
    }
  } catch (err) {
    console.error('[Resonance] online battle resync', err);
  }
}

/** Leaving an online battle (modes/duel.js leaveDuel): the match is over for this phone. */
export function onlineLeave() {
  if (pending && ONLINE.match) {
    leftMatch = ONLINE.match.id; // keep the match and the socket until the server has that end (`over`)
    return;
  }
  closeMatch();
}

/** Battle footer while online: text when it is not your turn, or null. */
export function onlineFooter() {
  if (!battle || !battle.online || battle.over || !ONLINE.match) {
    return null;
  }
  const other = ONLINE.match.names[2 - ONLINE.match.me];
  if (ONLINE.paused) {
    return {
      button: 'En attente…',
      phase: `${other} a perdu la connexion. En attente de son retour…`,
    };
  }
  if (!myTurn()) {
    return { button: `Au tour ${ofName(other)}…`, phase: `${other} joue.` };
  }
  return null;
}

// Startup statements, run in their original order (see index.js).
export function init() {
  if (!CAMP_TABS.some(x => x[0] === 'online')) {
    CAMP_TABS.push(['online', 'En ligne']);
  }
  // « Nouveau » card on Home: opens Camp › En ligne
  NEWS_ENTRIES.unshift([
    'i-team',
    'Combats en ligne',
    'Affrontez d’autres dresseurs connectés avec votre équipe actuelle : Camp › En ligne, touchez « Défier ».',
    'online',
  ]);
  NEWS_ENTRIES.splice(8);
  document.addEventListener('click', e => {
    if (!e.target.closest('[data-news="online"]')) {
      return;
    }
    SCREEN_STATE.campTab = 'online';
    goTo('camp');
  });
  HOOKS.combat.push(onCombat);
  HOOKS.event.push(onEvent);
  HOOKS.undo.push(onUndo);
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
    if (currentScreen !== 'camp' || SCREEN_STATE.campTab !== 'online') {
      onlineDisconnect(); // kept while in a match
    }
  });
  if (readLS('onlineMatch', '')) {
    onlineConnect(); // the page was reloaded during a match: rejoin it
    setTimeout(() => {
      if (!ONLINE.match && readLS('onlineMatch', '') && ONLINE.status !== 'on') {
        writeLS('onlineMatch', ''); // server out of reach: that match is over by now
        onlineDisconnect();
      }
    }, REJOIN_MS);
  }
}
