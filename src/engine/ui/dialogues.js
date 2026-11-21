/* Pokémon world (dialogues, silhouettes, maps, badge case, Shop, Bag, sounds) (added in v4.73). */

import { PROFILE } from '../state/game-state.js';
import { reducedMotion } from '../core/utils.js';
import { HOOKS } from '../core/hooks.js';
import { currentScreen } from '../core/navigation.js';
import { PREFERENCES, savePref } from './preferences.js';
import { noise, playTone } from '../audio/sound-effects.js';
import { isAutomatedRun } from '../progression/prestige.js';
import { renderBag } from '../progression/quests-shop.js';
import { markPurchase } from '../../screens/bag/bagStore.js';
import { renderParams } from './settings.js';
import { refreshGrid } from '../../screens/team/teamStore.js';

let H;

const on = k => PREFERENCES[k] !== 0;

const directText = () => {
  try {
    return !!reducedMotion || H.classList.contains('a11y-rm') || !on('pokeStyleT') || !!isAutomatedRun;
  } catch (e) {
    return true;
  }
};

/* ---------- 10. house UI sounds (synthesized) ---------- */
const SOUNDS = {
  bip: () => {
    playTone(1760, 0, 0.035, 'square', 0.016);
    playTone(2349, 0.045, 0.04, 'square', 0.016);
  },
  ball: () => {
    noise(0, 0.03, 0.045, 5200);
    playTone(540, 0, 0.04, 'square', 0.02, 270);
    playTone(880, 0.06, 0.07, 'triangle', 0.03, 1320);
  },
  caisse: () => {
    playTone(1318, 0, 0.07, 'triangle', 0.04);
    playTone(1760, 0.08, 0.18, 'triangle', 0.04);
  },
  suite: () => playTone(1175, 0, 0.05, 'square', 0.015),
};

const playSound = k => {
  try {
    if (!PREFERENCES.sound || reducedMotion || !on('pokeStyleS')) {
      return;
    }
    SOUNDS[k] && SOUNDS[k]();
  } catch {
    /* Best effort: failure here is non-fatal. */
  }
};

const TAB_LIST = '.tabs>button,.bag-categories>button,.team-sheet-stages>.team-sheet-stage,.prep-tabs>button';

/* Shop counter and pocket bag: rendered by React (src/screens/bag/Counter.jsx) */

/* ---------- 4. text typed letter by letter ---------- */
// [typed element, framed box, absolute arrow?]
const DLG = [
  ['#story-scene .story-scene-text', e => e.closest('.story-scene-card'), false],
  ['#coach .coach-card p', e => e.closest('.coach-card'), false],
  ['#tip-card p', e => e.closest('#tip-card'), false],
  ['.professor-tip .dialogue-box', e => e, true],
  ['.home-hero-professor > p', e => e, false],
  ['.intro .dialogue-box', e => e, true],
  ['.prep-card .dialogue-box', e => e, true],
  ['.bag-counter-dialogue', e => e, true],
];

const SKIP = '.dialogue-speaker,button,input,select,textarea,label,svg,.typed-dialogue-arrow,.professor-avatar,.button';

const SEEN = new Set();

const JOBS = new Map();

const visible = e => !!(e.offsetParent || (e.getClientRects && e.getClientRects().length));

const key = e => e.textContent.replace(/\s+/g, ' ').trim();

const finishUp = j => {
  if (j.fini) {
    return;
  }
  j.fini = true;
  cancelAnimationFrame(j.raf);
  j.wraps.forEach(([w, t]) => {
    if (w.parentNode) {
      w.parentNode.replaceChild(document.createTextNode(t), w);
    }
  });
  if (j.box) {
    j.box.classList.remove('is-typing');
  }
  JOBS.delete(j.el);
};

const write = (e, box) => {
  const k = key(e);
  if (!k) {
    return;
  }
  if (SEEN.has(k)) {
    return;
  }
  SEEN.add(k);
  if (directText()) {
    return;
  }
  const nodes = [];
  const tw = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = tw.nextNode())) {
    if (!n.data.trim()) {
      continue;
    }
    const s = n.parentElement && n.parentElement.closest(SKIP);
    if (s && e.contains(s)) {
      continue;
    }
    nodes.push(n);
  }
  if (!nodes.length) {
    return;
  }
  const spans = [],
    wraps = [];
  nodes.forEach(t => {
    const w = document.createElement('span');
    w.className = 'typed-word';
    const txt = t.data;
    for (const ch of txt) {
      const c = document.createElement('span');
      c.className = 'typed-letter';
      c.textContent = ch;
      w.appendChild(c);
      spans.push(c);
    }
    t.parentNode.replaceChild(w, t);
    wraps.push([w, txt]);
  });
  const j = {
    el: e,
    box,
    spans,
    wraps,
    k: 0,
    t0: performance.now(),
    ms: PREFERENCES.fast ? 11 : Math.max(8, Math.min(26, 2600 / spans.length)),
    fini: false,
    raf: 0,
  };
  if (box) {
    box.classList.add('is-typing');
  }
  JOBS.set(e, j);
  const tick = now => {
    if (j.fini) {
      return;
    }
    if (!e.isConnected) {
      return finishUp(j);
    }
    // at most ~22 updates per second: several letters at once, fewer recalculations
    if (now - (j.last || 0) < 45 && j.k) {
      j.raf = requestAnimationFrame(tick);
      return;
    }
    j.last = now;
    // A frame's timestamp can predate t0 (busy phone at startup): never count a negative elapsed time.
    const k2 = Math.min(spans.length, Math.floor(Math.max(0, now - j.t0) / j.ms) + 1);
    for (let i = j.k; i < k2; i++) {
      spans[i].classList.add('is-shown');
    }
    j.k = k2;
    if (k2 >= spans.length) {
      return finishUp(j);
    }
    j.raf = requestAnimationFrame(tick);
  };
  j.raf = requestAnimationFrame(tick);
};

/* ---------- common pass after each screen change ---------- */
let rafScan;

const schedule = () => {
  if (!rafScan) {
    rafScan = requestAnimationFrame(scan);
  }
};

function scan() {
  rafScan = 0;
  try {
    for (const [sel, boxOf, abs] of DLG) {
      document.querySelectorAll(sel).forEach(e => {
        const box = boxOf(e);
        if (!box) {
          return;
        }
        if (!box.classList.contains('typed-dialogue')) {
          box.classList.add('typed-dialogue');
        }
        const hostName = abs ? box : e;
        if (!hostName.querySelector(':scope > .typed-dialogue-arrow')) {
          hostName.insertAdjacentHTML(
            'beforeend',
            `<i class="typed-dialogue-arrow${abs ? ' is-floating' : ''}" aria-hidden="true"></i>`
          );
        }
        // text already written once: we do not read the layout (avoids a forced recalculation on every DOM change)
        if (JOBS.has(e) || SEEN.has(key(e)) || !visible(e)) {
          return;
        }
        write(e, box);
      });
    }
    // cards: shinies captured
    const sh = (PROFILE && PROFILE.shiny) || [];
    // only when the Pokédex is displayed (otherwise hundreds of cards re-read on every battle action)
    // the React grid (Grid.jsx) renders .is-shiny and "✦ Chromatique" (Shiny): we redraw it if it has fallen behind
    if (
      currentScreen === 'pokedex' &&
      [...document.querySelectorAll('#pokedex .team-card')].some(c => {
        const b = c.querySelector('[data-open]');
        const id = b && b.dataset.open;
        return c.classList.contains('is-shiny') !== !!(id && sh.includes(id));
      })
    ) {
      refreshGrid();
    }
  } catch {
    /* Best effort: failure here is non-fatal. */
  }
}

// Statements executed at startup, in the original order (see index.js).
export function init() {
  H = document.documentElement;
  document.addEventListener(
    'click',
    e => {
      const t = e.target;
      if (!t || !t.closest) {
        return;
      }
      const nav = t.closest('.bottom-nav [data-t],#v4Menu [data-t]');
      if (nav) {
        let k = nav.dataset.t;
        if (k === 'ligue') {
          k = 'combat';
        }
        if (k && k !== currentScreen) {
          playSound('ball');
        }
        return;
      }
      const o = t.closest(TAB_LIST);
      if (o && o.getAttribute('aria-selected') !== 'true' && o.getAttribute('aria-pressed') !== 'true') {
        return playSound('bip');
      }
      if (t.closest('[data-scene="suite"],[data-co]')) {
        playSound('suite');
      }
    },
    true
  );
  // touching the box finishes the text; in a scene, the first touch does not advance
  document.addEventListener(
    'click',
    e => {
      if (!JOBS.size || !e.target || !e.target.closest) {
        return;
      }
      for (const j of [...JOBS.values()]) {
        const zone = j.box || j.el;
        const scene = j.el.closest('#story-scene');
        if (scene && scene.contains(e.target)) {
          if (e.target.closest('[data-scene="passer"]')) {
            finishUp(j);
            return;
          }
          finishUp(j);
          e.stopPropagation();
          e.preventDefault();
          return;
        }
        if (zone && zone.contains(e.target) && !e.target.closest('button,a,input,select,textarea')) {
          finishUp(j);
        }
      }
    },
    true
  );
  rafScan = 0;
  if (window.MutationObserver) {
    new MutationObserver(schedule).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }
  HOOKS.page.push(schedule);
  /* ---------- 9. Shop and Bag ---------- */
  // counter, pocket bag and is-shop / is-bag classes: React (src/screens/bag) and renderBag()
  HOOKS.purchase.push(() => {
    markPurchase();
    playSound('caisse');
    if (currentScreen === 'sac') {
      renderBag();
    }
  });
  /* ---------- Settings: options added to "Habillage Pokémon" (Pokémon skin) ---------- */
  // buttons added to "Habillage Pokémon" (Pokémon skin): rendered by React (src/screens/settings/panels/PokemonSkin.jsx)
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-poke-style]');
    if (!b) {
      return;
    }
    const k = b.dataset.pokeStyle === 't' ? 'poke-style-t' : 'poke-style-s';
    PREFERENCES[k] = on(k) ? 0 : 1;
    savePref();
    renderParams();
    if (k === 'pokeStyleS' && on(k)) {
      playSound('bip');
    }
  });
  schedule();
  window.__worldDialogues = { scan, write, finishUp, JOBS, VU: SEEN, son: playSound };
}
