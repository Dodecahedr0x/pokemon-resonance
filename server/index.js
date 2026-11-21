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
  wss.on('connection', ws => lobby.connect(ws));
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
