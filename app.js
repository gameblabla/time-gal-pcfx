/* app.js -- Time Gal for PC-FX : Web builder.
 *
 * Reads the player's zip of the Steam release, builds every movie of the
 * disc's movie track with tgcore.wasm in a pool of workers (worker.js),
 * checks each against the author's build (base/manifest.json), writes the
 * Form 2 track (disc.js) and hands back the disc as a zip. */

import { listZip, crc32, hex32, zipStored } from './zip.js';
import { formTwoTrack } from './disc.js';

const $ = (s) => document.querySelector(s);

function log(line, cls) {
  const box = $('#log');
  const empty = box.querySelector('.log-empty');
  if (empty) empty.remove();
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = line;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}
const status = (t) => { $('#build-status').textContent = t; };
const meter = (frac) => {
  const pct = (100 * Math.min(1, Math.max(0, frac))).toFixed(1) + '%';
  $('#meter').style.width = pct;
  $('#meter-pct').textContent = frac > 0 ? pct : '';
};
const fmtTime = (s) => (s >= 60 ? Math.floor(s / 60) + ' min ' : '') + Math.round(s % 60) + ' s';

let manifest = null;
let wasmModule = null;
let picked = null;
let lastUrl = null;
// ?base=DIR/ reads the manifest and base files from another folder (tests).
const BASE = new URLSearchParams(location.search).get('base') || 'base/';

/* ------------------------------------------------------------- startup */

async function start() {
  const cores = navigator.hardwareConcurrency || 4;
  const sel = $('#threads');
  const best = Math.max(1, Math.min(cores - 1, 12));
  for (let n = 1; n <= Math.max(cores, 1); n++) {
    const o = document.createElement('option');
    o.value = n; o.textContent = n + (n === best ? ' (default)' : '');
    if (n === best) o.selected = true;
    sel.appendChild(o);
  }
  const problems = [];
  try {
    const res = await fetch(BASE + 'manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('base/manifest.json is missing next to this page (run web/manifest.py)');
    manifest = await res.json();
    wasmModule = await WebAssembly.compileStreaming(fetch('tgcore.wasm'))
      .catch(async () => WebAssembly.compile(await (await fetch('tgcore.wasm')).arrayBuffer()));
  } catch (e) {
    problems.push('the base files did not load');
    log('ERROR: ' + e.message, 'err');
  }
  if (typeof VideoDecoder === 'undefined') {
    problems.push('no WebCodecs');
    log('This browser has no WebCodecs VideoDecoder: use a current Chrome or Edge.', 'err');
  } else {
    const s = await VideoDecoder.isConfigSupported({ codec: 'vp09.00.10.08', codedWidth: 1376, codedHeight: 1032 })
      .catch(() => ({ supported: false }));
    if (!s.supported) {
      problems.push('no VP9 decoder');
      log('This browser cannot decode VP9 with WebCodecs.', 'err');
    }
  }
  if (/firefox|fxios/i.test(navigator.userAgent)) {
    problems.push('Firefox is not supported, use Chrome or Edge');
    $('#btn-build').disabled = true;
  }
  status(problems.length ? 'cannot build: ' + problems.join(', ') : 'ready');
}

/* ------------------------------------------------------------- the zip */

function findSources(entries) {
  const byName = new Map();
  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    const base = e.name.split('/').pop().toLowerCase();
    if (!byName.has(base)) byName.set(base, e);
  }
  const jobs = [];
  const missing = [];
  for (const m of manifest.movies) {
    const want = (m.source.usm || m.source.acb).toLowerCase();
    const entry = byName.get(want);
    if (!entry) { missing.push(m.source.usm || m.source.acb); continue; }
    jobs.push({ name: m.name, source: m.source, args: m.args, sectorBytes: manifest.sector_bytes,
                entry, expect: m });
  }
  return { jobs, missing: [...new Set(missing)] };
}

/* ------------------------------------------------------------- the pool */

function runPool(jobs, threads) {
  // Longest first, so the opening is not left to run alone at the end.
  const queue = jobs.slice().sort((a, b) => b.entry.size - a.entry.size);
  const weight = new Map(jobs.map((j) => [j.name, Math.max(1, j.entry.size)]));
  const total = jobs.reduce((s, j) => s + weight.get(j.name), 0);
  const share = new Map();
  const results = new Map();
  const failures = [];
  const t0 = performance.now();
  const update = () => {
    let done = 0;
    for (const [name, f] of share) done += f * weight.get(name);
    const frac = done / total;
    meter(frac);
    const el = (performance.now() - t0) / 1000;
    const eta = frac > 0.02 ? el / frac - el : null;
    $('#meter-text').textContent = `${results.size} of ${jobs.length} movies, ${(100 * frac).toFixed(1)}%, ` +
      fmtTime(el) + (eta != null ? `, about ${fmtTime(eta)} left` : '');
  };
  let stopped = false;
  return new Promise((resolve) => {
    let live = 0;
    const workers = [];
    const next = (wk) => {
      const job = queue.shift();
      if (!job) {
        wk.terminate();
        if (--live === 0) resolve({ results, failures });
        return;
      }
      wk.job = job;
      wk.postMessage({ type: 'build', job: { name: job.name, source: job.source, args: job.args,
                                             sectorBytes: job.sectorBytes, entry: job.entry } });
    };
    for (let i = 0; i < Math.min(threads, queue.length); i++) {
      const wk = new Worker('worker.js', { type: 'module' });
      workers.push(wk);
      live++;
      wk.onerror = (e) => {
        failures.push({ name: wk.job ? wk.job.name : '?', error: e.message || 'worker error' });
        log('ERROR: worker: ' + (e.message || e), 'err');
        next(wk);
      };
      wk.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'ready') { next(wk); return; }
        if (m.type === 'progress') {
          const f = m.phase === 1 ? 0.3 * m.done / m.total : m.phase === 2 ? 0.3 + 0.6 * m.done / m.total : 0.92;
          share.set(m.name, f);
          update();
          return;
        }
        const job = wk.job;
        if (m.type === 'done') {
          share.set(m.name, 1);
          const ok = m.data.length === job.expect.size && m.crc === job.expect.crc32;
          if (ok) {
            results.set(m.name, m.data);
            log(`${m.name}: ${m.data.length} bytes, crc32 ${m.crc} matches (${m.seconds.toFixed(1)} s)`);
          } else {
            failures.push({ name: m.name, error: `got ${m.data.length} bytes crc32 ${m.crc}, ` +
                            `the reference is ${job.expect.size} bytes crc32 ${job.expect.crc32}` });
            log(`${m.name}: MISMATCH: ${m.data.length} bytes crc32 ${m.crc}, expected ` +
                `${job.expect.size} bytes crc32 ${job.expect.crc32}`, 'err');
          }
        } else if (m.type === 'failed') {
          share.set(m.name, 1);
          failures.push({ name: m.name, error: m.error });
          if (m.code === 'rgb') {
            // Every movie would fail the same way: stop now.
            if (!stopped) log('ERROR: ' + m.error, 'err');
            stopped = true;
            queue.length = 0;
          } else {
            log(`${m.name}: FAILED: ${m.error}`, 'err');
          }
        }
        update();
        next(wk);
      };
      wk.postMessage({ type: 'init', wasm: wasmModule });
    }
  });
}

/* ------------------------------------------------------------- the disc */

async function fetchBase(f) {
  const res = await fetch(BASE + f.file);
  if (!res.ok) throw new Error(BASE + f.file + ' is missing next to this page');
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.length !== f.size || hex32(crc32(data)) !== f.crc32) {
    throw new Error(BASE + f.file + ' does not match the manifest');
  }
  return data;
}

async function assemble(results) {
  const S = manifest.sector_bytes;
  const title = await fetchBase(manifest.title);
  // The movie data in track order, then the title still (author.py).
  const segments = manifest.movies.map((m) => ({ sector: m.sector, data: results.get(m.name) }));
  const titleSectors = Math.ceil(title.length / S);
  const titlePadded = new Uint8Array(titleSectors * S);
  titlePadded.set(title);
  segments.push({ sector: manifest.title.sector, data: titlePadded });
  const dataSectors = manifest.title.sector + titleSectors;

  let crc = 0;
  for (const s of segments) crc = crc32(s.data, crc);
  if (hex32(crc) !== manifest.movie_data.crc32 || dataSectors * S !== manifest.movie_data.size) {
    throw new Error('the assembled movie data does not match the reference');
  }

  let seg = 0;
  const sectorAt = (k) => {
    if (k < segments[seg].sector) seg = 0;   // the next copy starts over
    while (k >= segments[seg].sector + segments[seg].data.length / S) seg++;
    const o = (k - segments[seg].sector) * S;
    return segments[seg].data.subarray(o, o + S);
  };
  const parts = [];
  let size = 0;
  crc = 0;
  for (const block of formTwoTrack(dataSectors, sectorAt, manifest.track.lba,
                                   manifest.track.gap, manifest.track.min_track,
                                   manifest.track.copies)) {
    parts.push(block);
    size += block.length;
    crc = crc32(block, crc);
    if (parts.length % 8 === 0) {
      $('#meter-text').textContent = `writing the movie track: ${(size / 1048576).toFixed(0)} MiB`;
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (size !== manifest.track.size || hex32(crc) !== manifest.track.crc32) {
    throw new Error('the movie track does not match the reference');
  }
  log(`${manifest.track.file}: ${size} bytes, crc32 ${hex32(crc)} matches`, 'ok');

  const files = [];
  const cueRes = await fetch(BASE + manifest.cue);
  if (!cueRes.ok) throw new Error(BASE + manifest.cue + ' is missing');
  const cue = new Uint8Array(await cueRes.arrayBuffer());
  files.push({ name: manifest.cue, parts: [cue], crc: crc32(cue), size: cue.length });
  for (const f of manifest.base) {
    const data = await fetchBase(f);
    files.push({ name: f.file, parts: [data], crc: parseInt(f.crc32, 16), size: data.length });
  }
  files.push({ name: manifest.track.file, parts, crc, size });
  const readme = new TextEncoder().encode(
    'Time Gal for PC-FX\n==================\n\n' +
    'An unofficial port of Time Gal by gameblabla for the NEC PC-FX.\n' +
    'Built with the Time Gal for PC-FX web builder from your copy of\n' +
    'TIMEGAL HD Remaster (Steam).\n\n' +
    'Open ' + manifest.cue + ' in a PC-FX emulator, or burn it. Keep the .bin\n' +
    'files next to the .cue.\n\n' +
    files.map((f) => f.name.padEnd(20) + ' ' + f.size + ' bytes, crc32 ' + hex32(f.crc)).join('\n') + '\n');
  files.push({ name: 'README.txt', parts: [readme], crc: crc32(readme), size: readme.length });
  return zipStored(files);
}

/* ------------------------------------------------------------- build */

async function build() {
  if (!manifest || !wasmModule) { log('the base files did not load', 'err'); return; }
  if (!picked) { log('choose the zip of your TIMEGAL HD Remaster files first', 'err'); return; }
  if (typeof VideoDecoder === 'undefined') { log('this browser has no WebCodecs: cannot decode the movies', 'err'); return; }
  $('#btn-build').disabled = true;
  $('#log').innerHTML = '';
  meter(0);
  $('#meter-text').textContent = '';
  const t0 = performance.now();
  try {
    status('reading the zip...');
    const entries = await listZip(picked);
    const { jobs, missing } = findSources(entries);
    if (missing.length) {
      log(`The zip lacks ${missing.length} file(s) the disc needs: ${missing.slice(0, 8).join(', ')}` +
          (missing.length > 8 ? ', ...' : ''), 'err');
      throw new Error('this does not look like the TIMEGAL HD Remaster game folder (Steam, Windows)');
    }
    log(`zip: ${entries.length} entries, all ${jobs.length} movie sources found`);
    const threads = +$('#threads').value;
    status(`encoding ${jobs.length} movies on ${threads} thread(s)...`);
    const { results, failures } = await runPool(jobs, threads);
    if (failures.some((f) => /\(RGB\) pictures/.test(f.error))) {
      throw new Error('no disc was written: this browser cannot give the decoder output the build needs.');
    }
    if (failures.length) {
      throw new Error(`${failures.length} movie(s) did not come out identical to the reference build; ` +
        'no disc was written. If your game files are the Steam release, try another browser ' +
        '(the VP9 decoder must be a conforming one).');
    }
    status('writing the movie track...');
    const zip = await assemble(results);
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(zip);
    const a = document.createElement('a');
    a.href = lastUrl;
    a.download = 'timegal_pc-fx.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    const took = (performance.now() - t0) / 1000;
    status(`done in ${fmtTime(took)}: ${(zip.size / 1048576).toFixed(0)} MiB`);
    meter(1);
    $('#meter-text').textContent = 'done: timegal_pc-fx.zip';
    log(`done: timegal_pc-fx.zip (${(zip.size / 1048576).toFixed(0)} MiB) in ${fmtTime(took)}. ` +
        'If the download did not start, press Build again.', 'ok');
  } catch (e) {
    log('ERROR: ' + e.message, 'err');
    status('failed');
    console.error(e);
  } finally {
    $('#btn-build').disabled = /firefox|fxios/i.test(navigator.userAgent);
  }
}

/* ------------------------------------------------------------- inputs */

function wireDrop() {
  const input = $('#f-zip');
  const card = input.closest('.card');
  const zone = input.closest('.drop');
  const tag = zone.querySelector('[data-role=status]');
  const show = (file) => {
    picked = file || null;
    tag.textContent = file ? `${file.name} (${(file.size / 1048576).toFixed(0)} MiB)` : 'nothing selected';
    zone.classList.toggle('done', !!file);
    zone.classList.remove('error');
  };
  input.addEventListener('change', () => show(input.files[0] || null));
  zone.addEventListener('click', (ev) => { if (ev.target !== input) input.click(); });
  const over = (ev) => { ev.preventDefault(); zone.classList.add('over'); };
  card.addEventListener('dragenter', over);
  card.addEventListener('dragover', over);
  card.addEventListener('dragleave', (ev) => {
    if (!ev.relatedTarget || !card.contains(ev.relatedTarget)) zone.classList.remove('over');
  });
  card.addEventListener('drop', (ev) => {
    ev.preventDefault();
    zone.classList.remove('over');
    const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (f) show(f); else zone.classList.add('error');
  });
}

$('#btn-build').addEventListener('click', build);
wireDrop();
start();
