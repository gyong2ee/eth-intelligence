// Cloudflare Workers entry point. Serves the static site from the repo root (assets binding)
// and runs the existing Vercel-style handlers in api/ unchanged through a small req/res shim.
// The Vercel CDN caching that `Cache-Control: s-maxage=…, stale-while-revalidate=…` gave us is
// reproduced with the Workers Cache API, so upstream APIs see the same request volume.
import bybit from '../api/bybit.js';
import cmc from '../api/cmc.js';
import derivatives from '../api/derivatives.js';
import etf from '../api/etf.js';
import kimchi from '../api/kimchi.js';
import liquidity from '../api/liquidity.js';
import macro from '../api/macro.js';
import market from '../api/market.js';
import oiHistory from '../api/oi-history.js';
import staking from '../api/staking.js';
import yields from '../api/yields.js';

// Node's fetch (what the handlers ran on in Vercel) sends "User-Agent: node" when a request sets
// none; Workers send no User-Agent at all, and some upstreams (CoinGecko, Binance) answer 403
// to that. Add the same default so every handler sees the upstream behave as it did on Vercel.
const nativeFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const req = new Request(input, init);
  if (req.headers.has('User-Agent')) return nativeFetch(req);
  const headers = new Headers(req.headers);
  headers.set('User-Agent', 'node');
  return nativeFetch(new Request(req, { headers }));
};

// Same routes Vercel exposed (files starting with "_" are helpers, not routes).
const ROUTES = {
  bybit, cmc, derivatives, etf, kimchi, liquidity, macro, market,
  'oi-history': oiHistory, staking, yields,
};

// Binance (fapi) answers 403 and CoinGecko answers 429 to Cloudflare's shared egress IPs, so
// these routes are relayed from the Vercel deployment (Seoul) while it stays up. The data and
// JSON are exactly what Vercel serves. Set VERCEL_ORIGIN to change the origin.
const RELAYED = {
  derivatives: () => true,
  market: (q) => ['funding', 'oi', 'price'].includes(q.get('source')),
};
const DEFAULT_VERCEL_ORIGIN = 'https://eth-intelligence.vercel.app';
function relayHandler(env) {
  return async (req, res) => {
    const origin = String(env.VERCEL_ORIGIN || DEFAULT_VERCEL_ORIGIN).replace(/\/$/, '');
    try {
      const r = await fetch(origin + req.url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
      const body = await r.text();
      res.status(r.status);
      res.setHeader('Content-Type', r.headers.get('Content-Type') || 'application/json; charset=utf-8');
      // Vercel strips its CDN directives before answering, so restore the handlers' own policy.
      if (r.ok) res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
      res.end(body);
    } catch (e) {
      res.status(502).json({ error: 'Vercel relay: ' + e.message });
    }
  };
}

// Run a Node/Vercel style handler(req, res) and turn what it wrote into a Response.
function runHandler(handler, request, url) {
  return new Promise((resolve, reject) => {
    let status = 200, done = false;
    const headers = new Headers();
    const finish = (body) => {
      if (done) return;
      done = true;
      resolve(new Response(request.method === 'HEAD' ? null : body, { status, headers }));
    };
    const query = {};
    for (const [k, v] of url.searchParams) query[k] = k in query ? [].concat(query[k], v) : v;
    const req = {
      method: request.method,
      url: url.pathname + url.search,
      query,
      headers: Object.fromEntries(request.headers),
    };
    const res = {
      get statusCode() { return status; },
      set statusCode(v) { status = v; },
      status(code) { status = code; return res; },
      setHeader(k, v) { headers.set(k, String(v)); return res; },
      getHeader(k) { return headers.get(k); },
      json(obj) {
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json; charset=utf-8');
        finish(JSON.stringify(obj));
        return res;
      },
      send(body) {
        if (body !== null && typeof body === 'object' && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return res.json(body);
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'text/html; charset=utf-8');
        finish(body ?? '');
        return res;
      },
      end(body) { finish(body ?? ''); return res; },
    };
    Promise.resolve()
      .then(() => handler(req, res))
      .then(() => { if (!done) finish(''); }, (e) => {
        if (done) return;
        status = 500;
        headers.set('Content-Type', 'application/json; charset=utf-8');
        finish(JSON.stringify({ error: String(e && e.message || e) }));
      })
      .catch(reject);
  });
}

// Parse s-maxage / stale-while-revalidate the way Vercel's CDN reads them.
function cdnPolicy(cc) {
  if (!cc) return null;
  const s = /(?:^|,)\s*s-maxage=(\d+)/i.exec(cc);
  if (!s) return null;
  const swr = /(?:^|,)\s*stale-while-revalidate=(\d+)/i.exec(cc);
  return { maxAge: +s[1], swr: swr ? +swr[1] : 0 };
}

// Browsers get what Vercel sends them: the CDN directives are not passed on.
function forClient(response, cacheStatus) {
  const r = new Response(response.body, response);
  r.headers.delete('X-Stored-At');
  r.headers.delete('X-Fresh-For');
  if (cdnPolicy(r.headers.get('X-Origin-Cache-Control') || r.headers.get('Cache-Control'))) {
    r.headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  }
  r.headers.delete('X-Origin-Cache-Control');
  if (cacheStatus) r.headers.set('X-Edge-Cache', cacheStatus);
  return r;
}

async function produce(handler, request, url, cacheKey, ctx) {
  const response = await runHandler(handler, request, url);
  const policy = cdnPolicy(response.headers.get('Cache-Control'));
  if (request.method === 'GET' && response.status === 200 && policy && policy.maxAge > 0) {
    const stored = new Response(response.clone().body, response);
    stored.headers.set('X-Origin-Cache-Control', response.headers.get('Cache-Control'));
    stored.headers.set('Cache-Control', 'public, max-age=' + (policy.maxAge + policy.swr));
    stored.headers.set('X-Stored-At', String(Date.now()));
    stored.headers.set('X-Fresh-For', String(policy.maxAge));
    ctx.waitUntil(caches.default.put(cacheKey, stored));
  }
  return response;
}

async function handleApi(request, url, env, ctx) {
  const name = url.pathname.replace(/^\/api\//, '').replace(/\.js$/, '').replace(/\/$/, '');
  let handler = Object.hasOwn(ROUTES, name) ? ROUTES[name] : null;
  if (handler && Object.hasOwn(RELAYED, name) && RELAYED[name](url.searchParams)) handler = relayHandler(env);
  if (!handler) {
    return new Response('The page could not be found.\n\nNOT_FOUND\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return forClient(await runHandler(handler, request, url));
  }
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  const hit = await caches.default.match(cacheKey);
  if (hit) {
    const age = (Date.now() - Number(hit.headers.get('X-Stored-At') || 0)) / 1000;
    if (age < Number(hit.headers.get('X-Fresh-For') || 0)) return forClient(hit, 'HIT');
    // stale but inside stale-while-revalidate: answer now, refresh in the background
    ctx.waitUntil(produce(handler, request, url, cacheKey, ctx).catch(() => {}));
    return forClient(hit, 'STALE');
  }
  return forClient(await produce(handler, request, url, cacheKey, ctx), 'MISS');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return handleApi(request, url, env, ctx);
    // "/" is the start page (index.html), as on Vercel; every other path is the exact file.
    if (url.pathname === '/') return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
    return env.ASSETS.fetch(request);
  },
};
