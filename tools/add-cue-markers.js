#!/usr/bin/env node
// Make a copy of an HLS VOD stream with EXT-X-CUE-OUT / EXT-X-CUE-IN ad markers,
// so MediaTailor creates one ad break (one ADS/VAST request) per marker.
//
// Usage:
//   node tools/add-cue-markers.js <master.m3u8 URL> [--breaks 0,300,end] [--out ./marked] [--cue 0]
//
//   --breaks  Break positions in seconds; "end" = post-roll. Each one snaps to the nearest
//             segment boundary at or after that time (0 = pre-roll). Default: 0,300,end
//   --out     Output folder. Default: ./marked
//   --cue     Value written in EXT-X-CUE-OUT:<n>. MediaTailor's VOD examples use 0 (insert ads,
//             don't replace content). Default: 0
//
// Output keeps the master's relative layout (e.g. x36xhzz.m3u8 + url_0/....m3u8). Segment
// URIs are rewritten to absolute URLs on the original host, so you only upload the playlists.

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { breaks: '0,300,end', out: './marked', cue: '0' };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--breaks') args.breaks = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--cue') args.cue = argv[++i];
    else if (a === '-h' || a === '--help') args.help = true;
    else rest.push(a);
  }
  args.master = rest[0];
  return args;
}

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

const abs = (u, base) => new URL(u, base).toString();

function absolutizeTags(line, base) {
  return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${abs(u, base)}"`);
}

// Insert cue markers into a media playlist. Returns { text, placed: [{ requested, at, segIndex }] }
function markVariant(text, variantUrl, breaks, cueValue) {
  const lines = text.split(/\r?\n/);
  if (lines.some((l) => l.startsWith('#EXT-X-CUE-OUT'))) {
    throw new Error(`${variantUrl} already has CUE-OUT markers`);
  }

  // Find segments: the index of the first tag line of each segment and its start time.
  const segs = []; // { firstLine, uriLine, start, dur }
  let t = 0;
  let segFirstLine = null;
  let pendingDur = null;
  lines.forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    const isSegTag = s.startsWith('#EXTINF') || s.startsWith('#EXT-X-BYTERANGE') ||
      s.startsWith('#EXT-X-DISCONTINUITY') || s.startsWith('#EXT-X-PROGRAM-DATE-TIME') ||
      s.startsWith('#EXT-X-KEY') || s.startsWith('#EXT-X-MAP');
    if (isSegTag && segFirstLine === null) segFirstLine = i;
    if (s.startsWith('#EXTINF')) pendingDur = parseFloat(s.slice(8));
    if (!s.startsWith('#')) {
      segs.push({ firstLine: segFirstLine ?? i, uriLine: i, start: t, dur: pendingDur || 0 });
      t += pendingDur || 0;
      segFirstLine = null;
      pendingDur = null;
    }
  });
  if (!segs.length) throw new Error(`${variantUrl} has no segments`);
  const total = t;

  // Resolve break times to segment indexes.
  const insertBefore = new Map(); // segIndex -> requested label
  const placed = [];
  for (const b of breaks) {
    let idx;
    if (b === 'end') idx = segs.length - 1; // post-roll: before the last segment (per MediaTailor docs)
    else idx = segs.findIndex((s) => s.start >= b - 0.001);
    if (idx < 0) {
      console.warn(`  ! break at ${b}s is past the end (${total.toFixed(1)}s) — skipped`);
      continue;
    }
    if (insertBefore.has(idx)) continue;
    insertBefore.set(idx, b);
    placed.push({ requested: b, at: segs[idx].start, segIndex: idx });
  }

  const markerLines = [`#EXT-X-CUE-OUT:${cueValue}`, '#EXT-X-CUE-IN'];
  const firstLineToSeg = new Map(segs.map((s, i) => [s.firstLine, i]));
  const uriLines = new Set(segs.map((s) => s.uriLine));
  const out = [];
  lines.forEach((line, i) => {
    const segIdx = firstLineToSeg.get(i);
    if (segIdx !== undefined && insertBefore.has(segIdx)) out.push(...markerLines);
    if (uriLines.has(i)) out.push(abs(line.trim(), variantUrl));
    else if (line.startsWith('#')) out.push(absolutizeTags(line, variantUrl));
    else out.push(line);
  });
  return { text: out.join('\n'), placed, total, segments: segs.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.master) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 16).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(args.master ? 0 : 1);
  }
  const breaks = args.breaks.split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => (s === 'end' ? 'end' : Number(s)));
  if (breaks.some((b) => b !== 'end' && !isFinite(b))) throw new Error('--breaks must be numbers or "end"');

  const masterUrl = args.master;
  const masterName = path.basename(new URL(masterUrl).pathname);
  const masterText = await get(masterUrl);
  if (!masterText.includes('#EXT-X-STREAM-INF')) throw new Error('Not a master playlist (no EXT-X-STREAM-INF)');

  // Variant URIs: keep relative ones as-is in the master; absolute ones get mapped to a local path.
  const masterLines = masterText.split(/\r?\n/);
  const variants = [];
  const newMaster = masterLines.map((line, i) => {
    const s = line.trim();
    if (s.startsWith('#') || !s) {
      // Alternate renditions (EXT-X-MEDIA URI=...) aren't marked; point them at the original.
      return s.startsWith('#EXT-X-MEDIA') || s.startsWith('#EXT-X-I-FRAME') ? absolutizeTags(line, masterUrl) : line;
    }
    const isAbsolute = /^https?:\/\//i.test(s);
    const rel = isAbsolute ? `variant_${variants.length}.m3u8` : s.split('?')[0];
    variants.push({ url: abs(s, masterUrl), rel, label: masterLines[i - 1] || '' });
    return rel;
  });

  fs.mkdirSync(args.out, { recursive: true });
  console.log(`master  ${masterUrl}`);
  console.log(`breaks  ${breaks.join(', ')}   cue value ${args.cue}\n`);
  let reference = null;
  for (const v of variants) {
    const text = await get(v.url);
    const r = markVariant(text, v.url, breaks, args.cue);
    const file = path.join(args.out, v.rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, r.text + '\n');
    const where = r.placed.map((p) => `${p.requested}→${p.at.toFixed(2)}s`).join('  ');
    console.log(`  ${v.rel}  (${r.segments} segs, ${r.total.toFixed(1)}s)  breaks: ${where}`);
    const sig = r.placed.map((p) => p.at.toFixed(2)).join(',');
    if (reference === null) reference = sig;
    else if (sig !== reference) console.warn(`  ! break times differ from the first variant (${reference}) — renditions are not segment-aligned`);
  }
  fs.writeFileSync(path.join(args.out, masterName), newMaster.join('\n'));
  console.log(`\nwrote ${variants.length + 1} playlists to ${path.resolve(args.out)}/  (master: ${masterName})`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Error:', e.message);
    process.exit(1);
  });
}
module.exports = { markVariant };
