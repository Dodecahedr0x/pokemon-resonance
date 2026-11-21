import { version } from '../../../package.json';

/** WebSocket address of the online battle server: Render's host in production, the local server in dev. */
export const ONLINE_URL = import.meta.env.VITE_ONLINE_HOST
  ? `wss://${import.meta.env.VITE_ONLINE_HOST}`
  : `ws://${location.hostname || 'localhost'}:8790`;

/** Only players on the same build can battle: two engines must agree on every rule. */
export const ONLINE_VERSION = version;
