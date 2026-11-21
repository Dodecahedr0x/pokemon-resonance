import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createLobby } from './lobby.js';

/** Starts the HTTP + WebSocket server. Timers can be shortened for tests. */
export function startServer({ port = Number(process.env.PORT) || 8790, ...timers } = {}) {
  const http = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const wss = new WebSocketServer({ server: http, maxPayload: 1 << 20 });
  const lobby = createLobby(timers);
  // Render's proxy appends the address it saw to x-forwarded-for: the last entry is the one a client cannot forge.
  wss.on('connection', (ws, req) => {
    const fwd = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .pop()
      .trim();
    lobby.connect(ws, fwd || req.socket.remoteAddress || '');
  });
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
