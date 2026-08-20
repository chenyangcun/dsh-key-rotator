// Tavily + Firecrawl key-rotation gateway, packaged as a dsh plugin.
//
// Loaded through the profile patch layer (cordis.patch.yml), so it rides inside
// the dsh process: the HTTP server starts when the profile loads and shuts down
// with the plugin fiber — no standalone process.
//
// Routes:
//   POST /tavily/search   → (round-robin) https://api.tavily.com/search
//   POST /firecrawl/v2/*  → (round-robin) https://api.firecrawl.dev/v2/*
//
// Keystores:
//   tavily    ~/.modsearch/tavily-keys.json       (JSON array of strings)
//             or TAVILY_ROTATOR_KEYS="tvly-a,tvly-b"
//   firecrawl ~/.modsearch/firecrawl-keys.json    (JSON array of strings)
//             or FIRECRAWL_ROTATOR_KEYS="fc-a,fc-b"
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'tavily-rotator';

const COOLDOWN_MS = 5 * 60 * 1000;
const RETRY_STATUSES = new Set([401, 402, 403, 429, 432, 433]);

const mask = (k) => (k.length <= 8 ? k[0] + '…' : k.slice(0, 8) + '…');

const serviceDefs = [
  {
    id: 'tavily',
    prefix: '/tavily',
    baseUrl: 'https://api.tavily.com',
    defaultKeysFile: join(homedir(), '.modsearch', 'tavily-keys.json'),
    envVar: 'TAVILY_ROTATOR_KEYS',
  },
  {
    id: 'firecrawl',
    prefix: '/firecrawl',
    baseUrl: 'https://api.firecrawl.dev',
    defaultKeysFile: join(homedir(), '.modsearch', 'firecrawl-keys.json'),
    envVar: 'FIRECRAWL_ROTATOR_KEYS',
  },
];

export function apply(ctx, config = {}) {
  const host = config.host || '127.0.0.1';
  const port = Number(config.port || 8787);

  const mtimeMs = (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return -1;
    }
  };

  const createService = (def) => {
    const keysFile = config[`${def.id}KeysFile`] || def.defaultKeysFile;
    const loadKeys = () => {
      if (process.env[def.envVar]) {
        return process.env[def.envVar].split(',').map((s) => s.trim()).filter(Boolean);
      }
      try {
        const arr = JSON.parse(readFileSync(keysFile, 'utf8'));
        if (!Array.isArray(arr)) throw new Error('expected a JSON array of strings');
        return arr.map((s) => String(s).trim()).filter(Boolean);
      } catch (err) {
        console.error(`[rotator] ${def.id}: cannot load keys from ${keysFile}: ${err.message}`);
        return [];
      }
    };
    let keys = loadKeys();
    let keysMtimeMs = mtimeMs(keysFile);
    let idx = 0;
    const cooldown = new Map();

    const maybeReload = () => {
      const mt = mtimeMs(keysFile);
      if (mt !== -1 && mt !== keysMtimeMs) {
        keys = loadKeys();
        keysMtimeMs = mt;
        console.error(`[rotator] ${def.id}: reloaded ${keys.length} key(s) from ${keysFile}`);
      }
    };

    const pickKey = () => {
      const n = keys.length;
      if (n === 0) return null;
      for (let i = 0; i < n; i += 1) {
        const key = keys[idx % n];
        idx = (idx + 1) % n;
        if ((cooldown.get(key) || 0) <= Date.now()) return key;
      }
      let best = keys[0];
      let bestUntil = cooldown.get(best) || 0;
      for (const k of keys) {
        const u = cooldown.get(k) || 0;
        if (u < bestUntil) { bestUntil = u; best = k; }
      }
      return best;
    };

    const markCooldown = (key, status) => {
      cooldown.set(key, Date.now() + COOLDOWN_MS);
      console.error(`[rotator] ${def.id}: cooling ${mask(key)} (HTTP ${status}) for ${COOLDOWN_MS / 1000}s`);
    };

    return { def, keysFile, keys, keysMtimeMs, idx, cooldown, maybeReload, pickKey, markCooldown };
  };

  const services = serviceDefs.map(createService);

  const findService = (pathname) => {
    for (const svc of services) {
      if (pathname === svc.def.prefix || pathname.startsWith(svc.def.prefix + '/')) {
        return svc;
      }
    }
    return null;
  };

  const forward = async (svc, pathname, body) => {
    const rel = pathname.slice(svc.def.prefix.length) || '/';
    const url = svc.def.baseUrl + rel;
    const attempts = Math.max(1, svc.keys.length);
    let lastErr = new Error(`no ${svc.def.id} keys configured`);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const key = svc.pickKey();
      if (!key) break;
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body,
        });
      } catch (err) {
        lastErr = err;
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        console.error(`[rotator] ${new Date().toISOString()} ${svc.def.id}${rel} → ${res.status} via ${mask(key)}`);
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
      if (RETRY_STATUSES.has(res.status)) {
        svc.markCooldown(key, res.status);
        continue;
      }
      return res;
    }
    throw lastErr;
  };

  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, `http://${host}:${port}`);
    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      const now = Date.now();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        services: services.map((s) => ({
          id: s.def.id,
          prefix: s.def.prefix,
          keys: s.keys.length,
          cooling: [...s.cooldown.values()].filter((until) => until > now).length,
        })),
      }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('POST only');
      return;
    }
    const svc = findService(pathname);
    if (!svc) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: `unknown path prefix. known: ${services.map((s) => s.def.prefix).join(', ')}`,
      }));
      return;
    }
    svc.maybeReload();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    try {
      const upstream = await forward(svc, pathname, body);
      const text = await upstream.text();
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
      res.end(text);
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String((err && err.message) || err) }));
    }
  });

  ctx.effect(() => {
    server.listen(port, host, () => {
      for (const s of services) {
        console.error(`[rotator] ${s.def.id}: ${s.keys.length} key(s) at ${s.def.prefix} → ${s.def.baseUrl}`);
        if (s.keys.length === 0) {
          console.error(`[rotator]   add keys to ${s.keysFile} and the plugin picks them up automatically`);
        }
      }
    });
    return () =>
      new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
  });
}