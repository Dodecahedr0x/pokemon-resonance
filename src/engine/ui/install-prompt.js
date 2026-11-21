/* Install prompt: on a phone's first visit, once the launch screen is closed, a window suggests adding the game
   to the home screen (PWA). Chrome and Edge install it directly (beforeinstallprompt); Safari on iPhone and the
   other browsers get the steps to follow. Also registers the service worker in production. */

import { $, readLS, writeLS } from '../core/utils.js';
import { closeInstallPrompt, getInstallPrompt, openInstallPrompt } from '../../screens/overlays/shellOverlays.js';

const SEEN_KEY = 'res-install-prompt';
const SHOW_DELAY_MS = 700;

let deferredPrompt = null;

function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function isTouchDevice() {
  return matchMedia('(hover: none) and (pointer: coarse)').matches;
}

function isIOS() {
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** How the window helps: 'native' (install button), 'ios' (Share → home screen) or 'other' (browser menu). */
function installMode() {
  if (deferredPrompt) {
    return 'native';
  }
  return isIOS() ? 'ios' : 'other';
}

function shouldShow() {
  return isTouchDevice() && !isStandalone() && !readLS(SEEN_KEY, false);
}

function show() {
  if (!shouldShow()) {
    return;
  }
  setTimeout(() => {
    if (!shouldShow() || getInstallPrompt().open) {
      return;
    }
    openInstallPrompt(installMode());
    $('#install-prompt [data-install="ok"]')?.focus({ preventScroll: true });
  }, SHOW_DELAY_MS);
}

function dismiss() {
  writeLS(SEEN_KEY, true);
  closeInstallPrompt();
}

async function onInstallClick(e) {
  const b = e.target.closest('[data-install]');
  if (!b) {
    return;
  }
  if (b.dataset.install === 'ok' && deferredPrompt) {
    const prompt = deferredPrompt;
    deferredPrompt = null;
    dismiss();
    prompt.prompt();
    await prompt.userChoice.catch(() => null);
    return;
  }
  dismiss();
}

function onKeyDown(e) {
  if (e.key === 'Escape' && getInstallPrompt().open) {
    dismiss();
  }
}

function onBeforeInstallPrompt(e) {
  if (!shouldShow()) {
    return;
  }
  // Our window replaces the browser's own mini-bar.
  e.preventDefault();
  deferredPrompt = e;
  if (getInstallPrompt().open) {
    openInstallPrompt('native');
  }
}

function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) {
    return;
  }
  navigator.serviceWorker.register('/sw.js').catch(err => console.warn('Service worker not registered', err));
}

export function init() {
  registerServiceWorker();
  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  window.addEventListener('appinstalled', dismiss);
  document.addEventListener('click', onInstallClick);
  document.addEventListener('keydown', onKeyDown);
  let launchDone = false;
  try {
    launchDone = !!sessionStorage.getItem('res-launch');
  } catch {
    launchDone = true;
  }
  if (launchDone) {
    show();
  } else {
    document.addEventListener('launch-closed', show, { once: true });
  }
}
