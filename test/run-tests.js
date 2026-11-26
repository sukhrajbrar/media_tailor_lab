// node test/run-tests.js  — unit tests for core.js + end-to-end against the mock.
const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const core = require('../public/core.js');

let failures = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('  ok  ', name),
    (e) => { failures++; console.log('  FAIL', name, '\n       ', e.message); });
}

const userBody = `{
    "adsParams": {
      "app": "kidoodle",
      "coppa": "1",
    //   "slot_positions": "PREROLL,MIDROLL",
      "pod_ad_slots": "4",
    //   "time_positions": "0,300",
    //   "pod_times":"120,120"
    "pod_max_dur": "120"
    },
    "reportingMode": "client"
}`;

(async () => {
  console.log('core.js');
  await test('parses Postman body with // comments', () => {
    assert.deepStrictEqual(core.parseLooseJson(userBody), {
      adsParams: { app: 'kidoodle', coppa: '1', pod_ad_slots: '4', pod_max_dur: '120' },
      reportingMode: 'client',
    });
  });
  await test('keeps // inside strings and drops trailing commas', () => {
    assert.deepStrictEqual(core.parseLooseJson('{"u":"https://a/b", /* x */ "a":[1,2,],}'), { u: 'https://a/b', a: [1, 2] });
  });

  const { tracking } = require('./mock-mediatailor.js');
  const flat = core.flattenTracking(tracking);
  await test('flattens avails, ads and events', () => {
    assert.strictEqual(flat.avails.length, 2);
    assert.strictEqual(flat.avails[0].ads.length, 2);
    assert.strictEqual(flat.events.length, 21); // 3 ads x 7 events
  });

  await test('normal playback fires events in order, each once', () => {
    const s = new core.BeaconScheduler();
    s.merge(flat.events);
    const fired = [];
    for (let t = 0; t <= 40; t += 0.25) fired.push(...s.tick(t).fire.map((e) => `${e.adId}:${e.type}`));
    assert.deepStrictEqual(fired, [
      'A1:impression', 'A1:start', 'A1:firstQuartile', 'A1:midpoint', 'A1:thirdQuartile',
      'A1:complete', 'A2:impression', 'A2:start', 'A2:firstQuartile', 'A2:midpoint', 'A2:thirdQuartile', 'A2:complete',
    ]);
    // pause is interactive: never time-fired
    assert.strictEqual(s.interactive('pause', 'A1').length, 1);
  });

  await test('seeking past a break skips its beacons (default)', () => {
    const s = new core.BeaconScheduler();
    s.merge(flat.events);
    s.tick(0); s.tick(31); // jump from 0 → 31 over A1/A2 remaining
    const r = s.tick(400); // jump over mid-roll
    assert.strictEqual(r.jumped, true);
    assert.strictEqual(r.fire.length, 0);
    assert.strictEqual(r.skipped.length, 6);
  });

  await test('fireOnSeek fires crossed beacons', () => {
    const s = new core.BeaconScheduler();
    s.merge(flat.events);
    s.tick(100);
    const r = s.tick(400, { fireOnSeek: true });
    assert.strictEqual(r.fire.length, 6);
  });

  await test('findAdAt locates ad and position', () => {
    const hit = core.findAdAt(flat.avails, 20);
    assert.strictEqual(hit.ad.id, 'A2');
    assert.strictEqual(hit.ad.index, 2);
    assert.strictEqual(core.findAdAt(flat.avails, 100), null);
  });

  console.log('\nend-to-end (mock MediaTailor + server.js)');
  const root = path.join(__dirname, '..');
  const mock = spawn('node', ['test/mock-mediatailor.js'], { cwd: root, env: { ...process.env, MOCK_PORT: '5199' } });
  const srv = spawn('node', ['server.js'], { cwd: root, env: { ...process.env, PORT: '5174' } });
  let srvOut = '';
  srv.stdout.on('data', (d) => (srvOut += d));
  await new Promise((r) => setTimeout(r, 700));
  const base = 'http://localhost:5174';
  try {
    let sess;
    await test('POST /api/session resolves relative manifest/tracking URLs', async () => {
      const r = await fetch(base + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionUrl: 'http://localhost:5199/v1/session/abc/Test/index.m3u8', body: core.parseLooseJson(userBody) }) });
      sess = await r.json();
      assert.strictEqual(sess.status, 200);
      assert.strictEqual(sess.manifestUrl, 'http://localhost:5199/v1/master/abc/Test/index.m3u8?aws.sessionId=s-123');
      assert.strictEqual(sess.trackingUrl, 'http://localhost:5199/v1/tracking/abc/Test/s-123');
    });
    await test('GET /api/tracking returns tracking JSON', async () => {
      const j = await (await fetch(base + '/api/tracking?url=' + encodeURIComponent(sess.trackingUrl))).json();
      assert.strictEqual(j.data.avails.length, 2);
    });
    await test('POST /api/beacon fires with browser UA and reports status', async () => {
      const j = await (await fetch(base + '/api/beacon', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://localhost:5199/beacon/A1/impression?n=0', userAgent: 'TestUA/1.0' }) })).json();
      assert.strictEqual(j.status, 204);
      const hits = await (await fetch('http://localhost:5199/hits')).json();
      assert.ok(hits.some((h) => h.beacon === '/beacon/A1/impression' && h.ua === 'TestUA/1.0'));
      assert.deepStrictEqual(hits[0].session.adsParams.pod_ad_slots, '4');
    });
    await test('GET /proxy passes manifests through with CORS', async () => {
      const r = await fetch(base + '/proxy?url=' + encodeURIComponent(sess.manifestUrl));
      assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
      assert.match(await r.text(), /#EXTM3U/);
    });
    await test('serves the UI', async () => {
      const html = await (await fetch(base + '/')).text();
      assert.match(html, /MediaTailor Ads Lab/);
      const js = await (await fetch(base + '/core.js')).text();
      assert.match(js, /BeaconScheduler/);
    });
  } finally {
    mock.kill(); srv.kill();
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
  process.exit(failures ? 1 : 0);
})();
