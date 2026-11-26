#!/usr/bin/env node
// MediaTailor Ads Lab — local helper server (no dependencies, Node 18+).
//
//   node server.js            -> http://localhost:5173
//   PORT=8080 node server.js
//
// Endpoints used by the UI:
//   POST /api/session   { sessionUrl, body }   -> POSTs session init to MediaTailor
//   GET  /api/tracking?url=...                 -> fetches the client-side tracking JSON
//   POST /api/beacon    { url, userAgent }     -> fires one beacon (GET) and reports the status
//   GET  /proxy?url=...                        -> CORS proxy for manifests / segments

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT || 5173);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function ts() {
  return new Date().toISOString().slice(11, 23);
}

function log(...args) {
  console.log(`[${ts()}]`, ...args);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isHttpUrl(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch {
    return false;
  }
}

function absolutize(maybeRelative, base) {
  if (!maybeRelative) return null;
  try {
    return new URL(maybeRelative, base).toString();
  } catch {
    return maybeRelative;
  }
}

async function timedFetch(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const resp = await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'follow' });
    return { resp, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function absolutizePlaylist(text, baseUrl) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // URI="..." attributes (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, I-FRAME-STREAM-INF, ...)
        return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${absolutize(u, baseUrl)}"`);
      }
      return absolutize(trimmed, baseUrl);
    })
    .join('\n');
}

// ---------- API handlers ----------

async function handleSession(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'Request body must be JSON: { sessionUrl, body }' });
  }
  const { sessionUrl, body } = payload || {};
  if (!isHttpUrl(sessionUrl)) return sendJson(res, 400, { error: 'sessionUrl must be an http(s) URL' });

  log('SESSION  POST', sessionUrl);
  log('SESSION  body', JSON.stringify(body));
  try {
    const { resp, ms } = await timedFetch(sessionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    const manifestUrl = data ? absolutize(data.manifestUrl, sessionUrl) : null;
    const trackingUrl = data ? absolutize(data.trackingUrl, sessionUrl) : null;
    log(`SESSION  -> HTTP ${resp.status} in ${ms}ms`);
    if (manifestUrl) log('SESSION  manifest', manifestUrl);
    if (trackingUrl) log('SESSION  tracking', trackingUrl);
    sendJson(res, 200, {
      status: resp.status,
      ms,
      raw: data ?? text,
      manifestUrl,
      trackingUrl,
    });
  } catch (err) {
    log('SESSION  failed:', err.message);
    sendJson(res, 502, { error: `Session request failed: ${err.message}` });
  }
}

async function handleTracking(req, res, query) {
  const url = query.get('url');
  if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'url must be an http(s) URL' });
  try {
    const { resp, ms } = await timedFetch(url, { headers: { Accept: 'application/json' } });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    const avails = data && Array.isArray(data.avails) ? data.avails.length : 0;
    log(`TRACKING -> HTTP ${resp.status} in ${ms}ms, ${avails} avail(s)`);
    sendJson(res, 200, { status: resp.status, ms, data, raw: data ? undefined : text });
  } catch (err) {
    log('TRACKING failed:', err.message);
    sendJson(res, 502, { error: `Tracking request failed: ${err.message}` });
  }
}

async function handleBeacon(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'Request body must be JSON: { url }' });
  }
  const { url, userAgent, label } = payload || {};
  if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'url must be an http(s) URL' });
  try {
    const headers = {};
    if (userAgent) headers['User-Agent'] = userAgent;
    const { resp, ms } = await timedFetch(url, { headers }, 10000);
    // Drain the body so the connection can be reused.
    await resp.arrayBuffer().catch(() => {});
    log(`BEACON   ${label || ''} -> HTTP ${resp.status} in ${ms}ms  ${url}`);
    sendJson(res, 200, { status: resp.status, ms, finalUrl: resp.url });
  } catch (err) {
    log(`BEACON   ${label || ''} failed: ${err.message}  ${url}`);
    sendJson(res, 200, { status: 0, error: err.message });
  }
}

async function handleProxy(req, res, query) {
  const url = query.get('url');
  if (!isHttpUrl(url)) {
    res.writeHead(400, { 'Access-Control-Allow-Origin': '*' });
    return res.end('url must be an http(s) URL');
  }
  try {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const { resp } = await timedFetch(url, { headers }, 30000);
    const outHeaders = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = resp.headers.get(h);
      if (v) outHeaders[h] = v;
    }
    // fetch() already decompressed the body, so don't pass content-length for encoded responses.
    if (resp.headers.get('content-encoding')) delete outHeaders['content-length'];

    // Playlists: make every URI absolute against the *original* URL. Otherwise the player
    // resolves relative paths against /proxy?url=... and requests the wrong host.
    const ctype = (resp.headers.get('content-type') || '').toLowerCase();
    const looksLikePlaylist = ctype.includes('mpegurl') || /\.m3u8($|\?)/i.test(new URL(url).pathname);
    if (looksLikePlaylist && resp.ok) {
      const text = await resp.text();
      if (text.trimStart().startsWith('#EXTM3U')) {
        const body = absolutizePlaylist(text, resp.url || url);
        delete outHeaders['content-length'];
        res.writeHead(resp.status, outHeaders);
        return res.end(body);
      }
      res.writeHead(resp.status, outHeaders);
      return res.end(text);
    }

    res.writeHead(resp.status, outHeaders);
    if (!resp.body) return res.end();
    Readable.fromWeb(resp.body).on('error', () => res.destroy()).pipe(res);
  } catch (err) {
    log('PROXY    failed:', err.message, url);
    res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
    res.end(`Proxy failed: ${err.message}`);
  }
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }

  try {
    if (pathname === '/api/session' && req.method === 'POST') return await handleSession(req, res);
    if (pathname === '/api/tracking' && req.method === 'GET') return await handleTracking(req, res, searchParams);
    if (pathname === '/api/beacon' && req.method === 'POST') return await handleBeacon(req, res);
    if (pathname === '/proxy' && req.method === 'GET') return await handleProxy(req, res, searchParams);
    if (req.method === 'GET') return serveStatic(req, res, pathname);
    res.writeHead(405);
    res.end('Method not allowed');
  } catch (err) {
    log('ERROR', err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  MediaTailor Ads Lab running at  http://localhost:${PORT}\n`);
});
