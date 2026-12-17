#!/usr/bin/env node
/**
 * Local relay for fingerprint machines that cannot reach the backend directly
 * (no "-" on the keypad, http only, …). The machine sends plain http to this
 * computer; the relay forwards /iclock/* to the Kaksha backend over https.
 *
 *   node tools/iclock-relay.js [port] [backend]
 *   default: port 8081, backend https://tutordesk-backend.onrender.com
 *
 * Machine: Cloud Server Setting → Enable Domain Name OFF, Server Address =
 * this computer's IP (e.g. 192.168.137.1), Server Port = 8081, HTTPS OFF.
 */
const http = require('http');

const PORT = Number(process.argv[2]) || 8081;
const BACKEND = (process.argv[3] || 'https://tutordesk-backend.onrender.com').replace(/\/$/, '');

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const started = Date.now();
    try {
      const r = await fetch(BACKEND + req.url, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'text/plain' },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        signal: AbortSignal.timeout(90000), // Render may need ~50 s to wake up
      });
      const text = await r.text();
      // The machine sets its clock from the Date header: pass the backend's on.
      const date = r.headers.get('date');
      if (date) res.setHeader('Date', date);
      res.writeHead(r.status, { 'content-type': 'text/plain' });
      res.end(text);
      console.log(`${new Date().toLocaleTimeString()} ${req.method} ${req.url} (${body.length} B) -> ${r.status} in ${Date.now() - started} ms`);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('relay error');
      console.log(`${new Date().toLocaleTimeString()} ${req.method} ${req.url} -> ERROR ${e.message}`);
    }
  })
  .listen(PORT, '0.0.0.0', () => console.log(`iclock relay on :${PORT} -> ${BACKEND}`));
