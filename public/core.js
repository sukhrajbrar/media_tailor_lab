// Pure logic shared by the UI (and the tests): JSON-with-comments parsing,
// MediaTailor tracking-response flattening and beacon scheduling.
(function (root) {
  'use strict';

  // Strip // and /* */ comments (outside of strings) and trailing commas,
  // so Postman-style bodies like the one in the README parse as JSON.
  function stripJsonComments(src) {
    let out = '';
    let i = 0;
    let inStr = false;
    while (i < src.length) {
      const c = src[i];
      const n = src[i + 1];
      if (inStr) {
        out += c;
        if (c === '\\') {
          out += n ?? '';
          i += 2;
          continue;
        }
        if (c === '"') inStr = false;
        i++;
        continue;
      }
      if (c === '"') {
        inStr = true;
        out += c;
        i++;
        continue;
      }
      if (c === '/' && n === '/') {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && n === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      out += c;
      i++;
    }
    // Remove trailing commas: { "a": 1, } and [1, 2, ]
    return out.replace(/,(\s*[}\]])/g, '$1');
  }

  function parseLooseJson(src) {
    return JSON.parse(stripJsonComments(src));
  }

  const num = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v : d);

  // Turn MediaTailor's client-side tracking JSON into:
  //   avails: [{ id, start, duration, ads: [{ id, start, duration, index, count, ... }] }]
  //   events: [{ key, type, time, urls, adId, availId, scope }]
  function flattenTracking(data) {
    const avails = [];
    const events = [];
    const list = (data && Array.isArray(data.avails)) ? data.avails : [];

    list.forEach((avail, ai) => {
      const availId = avail.availId || `avail-${ai}`;
      const aStart = num(avail.startTimeInSeconds);
      const aDur = num(avail.durationInSeconds);
      const ads = Array.isArray(avail.ads) ? avail.ads : [];
      const outAds = ads.map((ad, di) => ({
        id: ad.adId || `ad-${di}`,
        creativeId: ad.creativeId || '',
        adSystem: ad.adSystem || '',
        title: ad.adTitle || '',
        start: num(ad.startTimeInSeconds),
        duration: num(ad.durationInSeconds),
        index: di + 1,
        count: ads.length,
        availId,
      }));
      avails.push({ id: availId, start: aStart, duration: aDur, ads: outAds });

      // Ad-break level events (breakStart / breakEnd), if present.
      (avail.adBreakTrackingEvents || []).forEach((ev, ei) => {
        events.push(makeEvent(ev, { availId, adId: null, scope: 'break', fallbackTime: aStart, idx: `b${ei}` }));
      });

      ads.forEach((ad, di) => {
        const adId = outAds[di].id;
        (ad.trackingEvents || []).forEach((ev, ei) => {
          events.push(makeEvent(ev, { availId, adId, scope: 'ad', fallbackTime: outAds[di].start, idx: `${di}-${ei}` }));
        });
      });
    });

    events.sort((a, b) => a.time - b.time);
    return { avails, events };
  }

  // Interactive event types fire on player actions, not at a time offset.
  const INTERACTIVE = new Set(['pause', 'resume', 'mute', 'unmute', 'fullscreen', 'exitFullscreen',
    'playerExpand', 'playerCollapse', 'rewind', 'skip', 'clickTracking', 'click']);

  function makeEvent(ev, { availId, adId, scope, fallbackTime, idx }) {
    const type = ev.eventType || 'unknown';
    return {
      key: ev.eventId || `${availId}|${adId || 'break'}|${type}|${idx}`,
      type,
      time: num(ev.startTimeInSeconds, fallbackTime),
      urls: Array.isArray(ev.beaconUrls) ? ev.beaconUrls.filter(Boolean) : [],
      availId,
      adId,
      scope,
      interactive: INTERACTIVE.has(type),
    };
  }

  // Decides which time-based events to fire as playback advances.
  // Normal playback (small forward step) fires everything crossed.
  // A jump (seek / big gap) fires nothing unless fireOnSeek is set.
  class BeaconScheduler {
    constructor() {
      this.events = new Map(); // key -> event
      this.fired = new Set();
      this.lastTime = null;
    }

    reset() {
      this.events.clear();
      this.fired.clear();
      this.lastTime = null;
    }

    // Merge a new tracking response; returns how many new events were added.
    merge(events) {
      let added = 0;
      for (const e of events) {
        if (!this.events.has(e.key)) {
          this.events.set(e.key, e);
          added++;
        }
      }
      return added;
    }

    // Returns { fire: [events], skipped: [events], jumped: bool }
    tick(t, { maxStep = 1.5, fireOnSeek = false } = {}) {
      const prev = this.lastTime;
      this.lastTime = t;
      const result = { fire: [], skipped: [], jumped: false };
      if (prev === null) {
        // First tick: treat as playback from just before 0 (so preroll at 0 fires)
        // if we're starting near the beginning, otherwise as a jump.
        if (t > Math.max(maxStep, 1.5)) {
          result.jumped = true;
          return this._collect(-Infinity, t, fireOnSeek, result);
        }
        return this._collect(-0.001, t, true, result);
      }
      const step = t - prev;
      if (step < 0) return result; // went backwards (seek back): fired stays fired
      if (step > maxStep) {
        result.jumped = true;
        return this._collect(prev, t, fireOnSeek, result);
      }
      return this._collect(prev, t, true, result);
    }

    _collect(from, to, fire, result) {
      for (const e of this.events.values()) {
        if (e.interactive || this.fired.has(e.key)) continue;
        if (e.time > from && e.time <= to + 0.05) {
          this.fired.add(e.key);
          (fire ? result.fire : result.skipped).push(e);
        }
      }
      result.fire.sort((a, b) => a.time - b.time);
      return result;
    }

    // Interactive events (pause, mute, ...) for the ad playing at time t.
    interactive(type, adId) {
      const out = [];
      for (const e of this.events.values()) {
        if (e.interactive && e.type === type && e.adId === adId) out.push(e);
      }
      return out;
    }
  }

  function findAdAt(avails, t) {
    for (const a of avails) {
      for (const ad of a.ads) {
        if (t >= ad.start && t < ad.start + ad.duration) return { avail: a, ad };
      }
      if (t >= a.start && t < a.start + a.duration) return { avail: a, ad: null };
    }
    return null;
  }

  const api = { stripJsonComments, parseLooseJson, flattenTracking, BeaconScheduler, findAdAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MTCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
