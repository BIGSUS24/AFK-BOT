'use strict';
// Tiny HTTP endpoint so Render / UptimeRobot have something to ping.
const http = require('http');

function start() {
  const port = Number.parseInt(process.env.PORT, 10);
  if (!port) return;
  http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); })
    .listen(port, () => console.log(`[Keepalive] listening on :${port}`));
}

module.exports = { start };
