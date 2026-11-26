// Minimal mock of MediaTailor's session-init / tracking / beacon endpoints for offline testing.
//   node test/mock-mediatailor.js   -> http://localhost:5199
// Then use session URL: http://localhost:5199/v1/session/abc/Test/index.m3u8
const http = require('http');
const PORT = Number(process.env.MOCK_PORT || 5199);
const hits = [];

function ev(type, t, i, ad) {
  return { eventType: type, eventId: `${ad}-${type}`, startTimeInSeconds: t, durationInSeconds: 0,
    beaconUrls: [`http://localhost:${PORT}/beacon/${ad}/${type}?n=${i}`] };
}
function ad(id, start, dur) {
  const q = ['impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete'];
  const times = [start, start, start + dur / 4, start + dur / 2, start + (3 * dur) / 4, start + dur];
  return { adId: id, startTimeInSeconds: start, durationInSeconds: dur,
    trackingEvents: q.map((t, i) => ev(t, times[i], i, id)).concat([ev('pause', start, 9, id)]) };
}
// MOCK_SHORT=1 squeezes the breaks into a ~40s test stream.
const S = process.env.MOCK_SHORT ? 1 / 3 : 1;
const tracking = {
  avails: [
    { availId: 'pre', startTimeInSeconds: 0, durationInSeconds: 30 * S, ads: [ad('A1', 0, 15 * S), ad('A2', 15 * S, 15 * S)] },
    { availId: 'mid', startTimeInSeconds: process.env.MOCK_SHORT ? 20 : 330, durationInSeconds: 20 * S,
      ads: [ad('B1', process.env.MOCK_SHORT ? 20 : 330, 20 * S)] },
  ],
};

if (require.main === module) http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'POST' && u.pathname.startsWith('/v1/session/')) {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      hits.push({ session: JSON.parse(b) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ manifestUrl: '/v1/master/abc/Test/index.m3u8?aws.sessionId=s-123',
        trackingUrl: '/v1/tracking/abc/Test/s-123' }));
    });
    return;
  }
  if (u.pathname.startsWith('/v1/tracking/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(tracking));
  }
  // Optional: serve a real HLS rendition from HLS_DIR (variant.m3u8 + segments).
  if (process.env.HLS_DIR && u.pathname.startsWith('/v1/master/') && !u.pathname.endsWith('index.m3u8')) {
    const f = require('path').join(process.env.HLS_DIR, require('path').basename(u.pathname));
    return require('fs').readFile(f, (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': f.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t' });
      res.end(buf);
    });
  }
  if (u.pathname.startsWith('/v1/master/')) {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nvariant.m3u8\n');
  }
  if (u.pathname.startsWith('/beacon/')) {
    hits.push({ beacon: u.pathname, ua: req.headers['user-agent'] });
    res.writeHead(204);
    return res.end();
  }
  if (u.pathname === '/hits') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(hits));
  }
  res.writeHead(404);
  res.end();
}).listen(PORT, () => console.log(`mock MediaTailor on http://localhost:${PORT}`));

module.exports = { tracking };
