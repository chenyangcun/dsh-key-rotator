#!/usr/bin/env node
// Standalone smoke test for dsh-key-rotator.
// Loads src/index.mjs with a fake Cordis ctx, starts the HTTP server on a
// throwaway port, and verifies: health shows both services, /tavily forwards
// to the real API, /firecrawl forwards to the real API, unknown prefix 404s.
//
// Usage: node scripts/standalone-test.mjs [port]
// Exit code 0 = all checks passed.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { homedir } = require('node:os');
const { join } = require('node:path');

const PORT = Number(process.argv[2] || 8799);
const PLUGIN = join(process.cwd(), 'src', 'index.mjs');
const mod = await import(PLUGIN);

const fakeCtx = {
  effect(fn) {
    const cleanup = fn();
    process.on('SIGTERM', async () => { if (cleanup) await cleanup(); process.exit(0); });
    process.on('SIGINT', async () => { if (cleanup) await cleanup(); process.exit(0); });
  },
};

mod.apply(fakeCtx, { port: PORT });
await new Promise((r) => setTimeout(r, 1200));

let failures = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) failures += 1;
};

try {
  // 1. health — both services present
  const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
  const ids = (health.services || []).map((s) => s.id).join(',');
  check('health shows tavily + firecrawl', ids.includes('tavily') && ids.includes('firecrawl'), ids);

  // 2. tavily forward
  const tavily = await fetch(`http://127.0.0.1:${PORT}/tavily/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'test', max_results: 1 }),
  });
  const tavilyJson = await tavily.json();
  check('tavily /search forwards', tavily.status === 200 && Array.isArray(tavilyJson.results), `HTTP ${tavily.status}`);

  // 3. firecrawl forward
  const fc = await fetch(`http://127.0.0.1:${PORT}/firecrawl/v2/scrape`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com' }),
  });
  const fcJson = await fc.json();
  const fcOk = fc.status === 200 && fcJson.success === true;
  check('firecrawl /v2/scrape forwards', fcOk, `HTTP ${fc.status}, success=${fcJson.success}`);

  // 4. unknown prefix -> 404 with hint
  const unknown = await fetch(`http://127.0.0.1:${PORT}/nope/x`, { method: 'POST', body: '{}' });
  check('unknown prefix -> 404 + hint', unknown.status === 404, `HTTP ${unknown.status}`);
} catch (err) {
  check('test run threw', false, err.message);
}

process.exit(failures === 0 ? 0 : 1);
