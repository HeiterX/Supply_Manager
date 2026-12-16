/**
 * Small authenticated, read-only request burst against synthetic CORE-16 data.
 * The fixture writes only test records and removes them in finally.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

assert.equal(process.env.CORE16_SYNTHETIC_SMOKE, '1', 'Explicitly opt into the synthetic smoke test');
const api = new URL(process.env.CORE11_BROWSER_API ?? 'http://localhost:4080/api/v1');
const database = new URL(process.env.DATABASE_URL ?? '');
for (const url of [api, database]) {
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'Use loopback only');
}
assert(api.protocol === 'http:' && api.pathname === '/api/v1' && !api.username && !api.password,
  'Use the local test API base URL');
assert.equal(database.searchParams.get('schema'), 'e2e', 'Use the dedicated e2e schema');
assert.match(database.pathname, /^\/supply_manager_(core16|ci)(?:_[a-z0-9]+)?$/, 'Use a disposable CORE-16 or CI database');

const { seedDiscoveryBrowser } = await import('../apps/api/test/discovery-browser-fixture.mjs');
const url = (suffix) => new URL('./api/v1/' + suffix, api.origin).href;
const fixture = await seedDiscoveryBrowser(api.href);

async function call(route, options = {}) {
  const response = await fetch(url(route), {
    ...options, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  assert(response.ok, `${route}: HTTP ${response.status}`);
  return response;
}

try {
  const { username, password } = fixture.procurement;
  const login = await call('auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = login.headers.getSetCookie().map((entry) => entry.split(';', 1)[0]).join('; ');
  assert(cookie, 'Login must set a session cookie');
  await login.arrayBuffer();
  // The shared marker matches 27 tasks with the same timestamp; their IDs
  // can put the target off page one. Search for the unique full title.
  const search = 'discovery/search?' + new URLSearchParams({ q: fixture.task.title });
  async function measure() {
    const start = performance.now();
    const response = await call(search, { headers: { Cookie: cookie } });
    const data = await response.json();
    assert(data.items.some((entry) => entry.entity === 'tasks' && entry.id === fixture.task.id),
      'Synthetic target must be present in task search results');
    return performance.now() - start;
  }

  await measure();
  const samples = [];
  for (let wave = 0; wave < 10; wave++) {
    // Settle all requests before fixture cleanup even after a failure.
    const results = await Promise.allSettled(Array.from({ length: 5 }, measure));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      samples.push(result.value);
    }
  }
  samples.sort((a, b) => a - b);
  const p = (n) => Math.round(samples[Math.ceil(n * samples.length) - 1]);
  console.log(JSON.stringify({ successfulRequests: samples.length, concurrency: 5, p50Ms: p(.5), p95Ms: p(.95), maxMs: p(1) }));
} finally {
  await fixture.cleanup();
}
