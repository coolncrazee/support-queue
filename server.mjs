// Local server: http://localhost:3000
// Serves the page and runs api/insight.js the same way Vercel does.
// Start with `npm start`. Put ANTHROPIC_API_KEY in .env.local (git-ignored) to enable AI.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT || 3000);
process.chdir(ROOT);

// Only these files are ever served, so .env.local, package files etc. can't leak.
const PUBLIC = new Set(['/index.html', '/tickets.csv', '/js/app.js', '/js/rules.js', '/js/checks.js']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.csv': 'text/csv; charset=utf-8' };

// Loaded lazily, so the core tool runs even before `npm install`.
let handler;
async function getHandler() {
  if (!handler) handler = (await import('./api/insight.js')).default;
  return handler;
}

function vercelStyle(res) {
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); return res; };
  return res;
}

http.createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);

  if (path === '/api/insight') {
    vercelStyle(res);
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 200_000) return res.status(413).json({ error: 'Too large' }); }
    try { req.body = raw ? JSON.parse(raw) : {}; } catch { return res.status(400).json({ error: 'Bad JSON' }); }
    try { return await (await getHandler())(req, res); }
    catch (err) {
      const missing = err?.code === 'ERR_MODULE_NOT_FOUND';
      return res.status(503).json({ error: missing ? 'Run `npm install` to enable AI suggestions' : 'AI function failed to load' });
    }
  }

  const file = path === '/' ? '/index.html' : path;
  if (!PUBLIC.has(file)) { res.writeHead(404); return res.end('Not found'); }
  const body = await readFile(join(ROOT, file));
  res.writeHead(200, { 'content-type': TYPES[extname(file)], 'cache-control': 'no-store' });
  res.end(body);
}).listen(PORT, () => {
  console.log(`Support queue running at http://localhost:${PORT}`);
  console.log(process.env.ANTHROPIC_API_KEY ? 'AI suggestions: on (key loaded from environment)' : 'AI suggestions: off (add ANTHROPIC_API_KEY to .env.local and restart)');
});
