/**
 * Cloudflare Pages Function — CORS-fixing proxy for the Dataloy Routing
 * API, hosted equivalent of dataloy-proxy.js (the local dev version of
 * this same script). Runs on Cloudflare's edge, not your machine, so it's
 * live for every visitor to the deployed site with nothing to run
 * locally.
 *
 * FILE NAME MATTERS HERE
 * This file must live at functions/api/dataloy-proxy/[[path]].js (note
 * the [[path]] segment, brackets included) — NOT functions/api/dataloy-
 * proxy.js. Cloudflare Pages Functions route by exact filename; a plain
 * dataloy-proxy.js only matches the exact URL /api/dataloy-proxy, not
 * sub-paths like /api/dataloy-proxy/route/route. Since the Dataloy
 * Routing API's real endpoint is at /route/route (see below), every
 * request this app makes IS to a sub-path — with the wrong filename,
 * those requests never reach this function at all; Cloudflare silently
 * falls back to serving index.html instead (200 OK, but HTML, not JSON —
 * this is exactly what "Unexpected token '<', "<!DOCTYPE "... is not
 * valid JSON" means if you see it). The [[path]] "rest parameter"
 * filename tells Cloudflare to route this function for /api/dataloy-
 * proxy AND everything under it.
 *
 * WHY THIS FUNCTION EXISTS AT ALL
 * Dataloy's Routing API (https://distances.dataloy.com) doesn't send an
 * Access-Control-Allow-Origin header, so browsers refuse to let a web
 * page's JavaScript read the response directly — the browser's own
 * Same-Origin Policy, not something client-side code can negotiate
 * around. This function sits between the browser and Dataloy: it
 * forwards the request untouched, then adds the missing CORS header on
 * the way back.
 *
 * KEY HANDLING
 * By default the app's API Key field is left blank, so most requests
 * arrive here with no X-API-Key header at all. In that case this function
 * falls back to a shared key of its own, read from the Cloudflare Pages
 * environment variable DATALOY_API_KEY — set it once in the dashboard
 * (Pages project -> Settings -> Environment variables -> add DATALOY_API_KEY
 * as a Secret, for both Production and Preview) and every visitor gets
 * working Dataloy distances with no setup on their end. The key lives only
 * in that environment variable; it is never written into index.html or any
 * other file that ships to the browser, so it can't be read via View
 * Source or dev tools. A visitor who types their own key into the app
 * still overrides the shared one, per-request, exactly as before. Either
 * way this function forwards the key straight to Dataloy and back — it
 * does not store or log it.
 *
 * FOLDER LAYOUT ON DEPLOY
 *   your-deploy-folder/
 *   ├── index.html                          <- the VoyCalc HTML file
 *   └── functions/
 *       └── api/
 *           └── dataloy-proxy/
 *               └── [[path]].js             <- this file
 * Cloudflare Pages auto-detects the functions/ folder at deploy time
 * (dashboard upload, git-connected build, or `wrangler pages deploy`) and
 * turns this into a route at /api/dataloy-proxy/* — no extra config.
 *
 * IN THE APP
 * Nothing to configure — the app's Dataloy API tab defaults the API
 * Endpoint URL field to this site's own /api/dataloy-proxy automatically
 * on first load, and the API Key field is meant to stay blank so every
 * visitor uses the shared DATALOY_API_KEY set up above. A visitor only
 * needs to touch either field to point at a different proxy (e.g. a local
 * dev proxy) or to override the shared key with their own.
 */

const DATALOY_ORIGIN = 'https://distances.dataloy.com';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'X-API-Key, Content-Type, Accept',
  'Access-Control-Max-Age': '86400',
  'Access-Control-Expose-Headers': 'Retry-After, X-Proxy-Cache',
};

// A route between two fixed coordinates doesn't change, so successful answers
// are cached at the Cloudflare edge for a day — repeat lookups (every Test
// Connection, every Refresh Dist) stop spending Dataloy's rate limit/quota.
const CACHE_TTL_SECONDS = 86400;

export async function onRequestOptions(){
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context){
  const url = new URL(context.request.url);
  // Strip this function's own mount path (/api/dataloy-proxy) so whatever
  // follows — e.g. /route/route?point=51.9,4.1&point=1.29,103.85 — is
  // forwarded to Dataloy exactly as the app sent it.
  const upstreamPath = url.pathname.replace(/^\/api\/dataloy-proxy/, '') + url.search;
  const upstreamUrl = DATALOY_ORIGIN + upstreamPath;

  // Browser's own key first; fall back to this deployment's shared
  // DATALOY_API_KEY secret when the visitor hasn't entered one.
  const apiKey = context.request.headers.get('X-API-Key') || context.env.DATALOY_API_KEY || '';

  const cache = (typeof caches !== 'undefined') ? caches.default : null;
  const cacheKey = new Request(upstreamUrl, { method: 'GET' });
  if(cache){
    try{
      const hit = await cache.match(cacheKey);
      if(hit){
        const h = new Headers(hit.headers);
        h.set('X-Proxy-Cache', 'HIT');
        for(const [k, v] of Object.entries(CORS_HEADERS)) h.set(k, v);
        return new Response(hit.body, { status: 200, headers: h });
      }
    }catch(e){ /* cache is best-effort */ }
  }

  const callUpstream = () => fetch(upstreamUrl, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey, 'Accept': 'application/json' },
  });

  let upstreamRes;
  try{
    upstreamRes = await callUpstream();
    // A 429 is passed straight back (no server-side retry — retrying a
    // throttled key only burns more of its quota); the app backs off itself.
  }catch(err){
    return new Response(JSON.stringify({ error: 'Proxy could not reach Dataloy: ' + err.message }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
  }

  const body = await upstreamRes.text();

  if(upstreamRes.status === 429){
    const ra = upstreamRes.headers.get('Retry-After') || '';
    return new Response(JSON.stringify({
      error: 'Dataloy rate limit or quota reached (HTTP 429) for the API key in use.',
      upstreamStatus: 429,
      upstreamBody: body.slice(0, 300),
    }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', ...(ra ? { 'Retry-After': ra } : {}), ...CORS_HEADERS },
    });
  }

  const contentType = upstreamRes.headers.get('content-type') || 'application/json';
  if(upstreamRes.ok && cache && contentType.includes('application/json')){
    try{
      context.waitUntil(cache.put(cacheKey, new Response(body, {
        status: 200,
        headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=' + CACHE_TTL_SECONDS },
      })));
    }catch(e){ /* best-effort */ }
  }
  return new Response(body, {
    status: upstreamRes.status,
    headers: { 'Content-Type': contentType, 'X-Proxy-Cache': 'MISS', ...CORS_HEADERS },
  });
}

// Any other method (POST, PUT, ...) isn't part of the Dataloy Routing API
// this app uses, and isn't handled by onRequestGet/onRequestOptions above —
// Cloudflare returns its own 404 for those, which is fine; not worth a
// custom handler for a path this app's JS never calls.
