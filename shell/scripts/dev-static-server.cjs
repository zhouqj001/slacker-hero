/* Minimal static dev server for `tauri dev`.
 *
 * `tauri dev` points the webview at build.devUrl (http://127.0.0.1:1430) but
 * nothing in beforeDevCommand used to serve that port — the webview loaded
 * "Could not connect to 127.0.0.1:1430" over the dark window background and
 * the shell looked like a dead black window (while the dsh backend, spawned
 * from Rust, kept running fine). This serves ../ui on that port.
 *
 * Runs forever (tauri CLI waits for devUrl to answer before starting the
 * binary). If the port is already served (e.g. a previous `npm run shell`
 * still around) this instance logs and exits 0 so dev still starts.
 *
 * maxHeaderSize is raised above node's 16KB default: the shell's WebKit cookie
 * jar accumulates one stale `dsh-auth` cookie per dsh boot (host-scoped), and
 * those ride along on the splash request. See `prune_stale_dsh_cookies` in
 * shell/src-tauri/src/lib.rs for the cleanup half of that fix.
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const uiDir = path.join(root, 'ui');
const host = '127.0.0.1';
const port = 1430;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer({ maxHeaderSize: 512 * 1024 }, (req, res) => {
  try {
    // Strip query, decode, normalize, and jail the path inside ui/.
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    let rel = path.normalize(urlPath).replace(/^([/\\]|\.\.)+/, '');
    if (rel === '' || rel === '.' || rel === '/') rel = 'index.html';
    let file = path.join(uiDir, rel);
    if (!file.startsWith(uiDir)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    let stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = fs.existsSync(file) ? fs.statSync(file) : null;
    }
    if (!stat || !stat.isFile()) {
      console.log(`[dev-static-server] ${req.method} /${rel} -> 404`);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`not found: ${rel}`);
      return;
    }
    // Request log: the shell's black window case is diagnosed by whether the
    // webview fetched the splash at all, so keep one line per request.
    console.log(`[dev-static-server] ${req.method} /${rel} -> 200 (${stat.size}B)`);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    res.writeHead(500).end(`dev server error: ${err && err.message}`);
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[dev-static-server] port ${port} already served; another dev server is running, exiting (dev can proceed)`);
    process.exit(0);
  }
  console.error(`[dev-static-server] failed: ${err.message}`);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`[dev-static-server] serving ${path.relative(root, uiDir)} at http://${host}:${port}`);
});
