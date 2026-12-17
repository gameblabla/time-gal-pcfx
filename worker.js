/* worker.js -- builds one movie at a time with tgcore.wasm.
 *
 * The same steps as tgenc (tgcore/tgenc.c), which built the reference disc:
 * VP9 decoded (WebCodecs here, FFmpeg there: both conforming decoders, so
 * the same pictures), each frame scaled and scanned, the plan made, the
 * clip decoded again and its drawings coded, then the sound. */

import { readEntry } from './zip.js';

let w = null;          // tgcore exports
const CLIP_GAIN = 2.2387211385683394;   // tgenc.c CLIP_GAIN (7 dB), clips only

const mem = () => new Uint8Array(w.memory.buffer);

function copyIn(bytes) {
  const p = w.tg_malloc(bytes.length);
  if (!p) throw new Error('out of WebAssembly memory');
  mem().set(bytes, p);
  return p;
}

/* VP9 uncompressed header: a key frame shows show_existing_frame = 0 and
 * frame_type = 0 (profiles 0-2; the remaster is profile 0). */
function isKey(byte) {
  if ((byte >> 6) !== 2) return false;
  return ((byte >> 3) & 1) === 0 && ((byte >> 2) & 1) === 0;
}

async function decoderConfig(width, height) {
  const base = { codec: 'vp09.00.10.08', codedWidth: width, codedHeight: height };
  for (const hw of ['prefer-software', 'no-preference']) {
    const c = { ...base, hardwareAcceleration: hw };
    try {
      const s = await VideoDecoder.isConfigSupported(c);
      if (s.supported) return c;
    } catch (_) { /* try the next */ }
  }
  throw new Error('this browser cannot decode VP9 with WebCodecs');
}

/* Decode every frame of the USM in order; onFrame(yPtr, uPtr, vPtr, strides)
 * runs for each one, synchronously, in display order. */
async function decodeAll(u, config, buffers, onFrame, progress) {
  const n = w.usm_frames(u);
  const W = w.usm_width(u), H = w.usm_height(u);
  const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
  let failure = null, done = 0;
  let chain = Promise.resolve();
  // Sized from each frame's allocationSize(): Firefox pads its frames (coded
  // size, aligned strides), so a tightly packed W x H buffer is too small.
  let host = new Uint8Array(W * H + 2 * cw * ch + 64);
  const decoder = new VideoDecoder({
    output(frame) {
      chain = chain.then(async () => {
        try {
          if (failure) return;
          const fmt = frame.format;
          if (!fmt) throw new Error('the decoder gave an unreadable (GPU) picture');
          const vr = frame.visibleRect;
          if (vr && (vr.width < W || vr.height < H)) {
            throw new Error(`decoded picture is ${vr.width}x${vr.height}, expected ${W}x${H}`);
          }
          const need = frame.allocationSize();
          if (host.length < need) host = new Uint8Array(need);
          const layout = await frame.copyTo(host);
          const m = mem();
          if (fmt === 'I420' || fmt === 'I420A') {
            for (let p = 0; p < 3; p++) {
              const { offset, stride } = layout[p];
              const pw = p ? cw : W, ph = p ? ch : H;
              const dst = buffers[p];
              for (let y = 0; y < ph; y++) m.set(host.subarray(offset + y * stride, offset + y * stride + pw), dst + y * pw);
            }
          } else if (fmt === 'NV12') {
            const yl = layout[0], uv = layout[1];
            for (let y = 0; y < H; y++) m.set(host.subarray(yl.offset + y * yl.stride, yl.offset + y * yl.stride + W), buffers[0] + y * W);
            for (let y = 0; y < ch; y++) {
              const row = uv.offset + y * uv.stride;
              const pu = buffers[1] + y * cw, pv = buffers[2] + y * cw;
              for (let x = 0; x < cw; x++) { m[pu + x] = host[row + 2 * x]; m[pv + x] = host[row + 2 * x + 1]; }
            }
          } else {
            const e = new Error(`this browser's VP9 decoder gives ${fmt} (RGB) pictures, not YUV, so the ` +
              'movies cannot come out identical to the reference build. Use a current Chrome or Edge.');
            e.code = 'rgb';
            throw e;
          }
          onFrame(W, cw);
          done++;
          if (progress) progress(done, n);
        } catch (e) {
          failure = failure || e;
        } finally {
          frame.close();
        }
      });
    },
    error(e) { failure = failure || e; },
  });
  decoder.configure(config);
  for (let i = 0; i < n && !failure; i++) {
    const p = w.usm_frame(u, i), size = w.usm_frame_size(u, i);
    const data = mem().slice(p, p + size);
    decoder.decode(new EncodedVideoChunk({
      type: i === 0 || isKey(data[0]) ? 'key' : 'delta',
      timestamp: Math.round(i * 1001000 / 30),
      data,
    }));
    while (decoder.decodeQueueSize > 8 && !failure) {
      await new Promise((r) => decoder.addEventListener('dequeue', r, { once: true }));
    }
    if (i % 16 === 15) await chain;     // keep the decoded frames from piling up
  }
  if (!failure) await decoder.flush().catch((e) => { failure = failure || e; });
  await chain;
  decoder.close();
  if (failure) throw failure;
  if (done !== n) throw new Error(`decoded ${done} of ${n} frames`);
}

async function buildMovie(job, post) {
  const a = job.args;
  const m = w.movie_new(a.sectors, a.drive_rate, a.chunk, a.slot_limit, a.cold ? 1 : 0, job.sectorBytes);
  const rgb = w.tg_malloc(256 * 448 * 3);
  let audio = 0, gain = 1.0, sourcePtr = 0, u = 0, scaler = 0, planes = [];
  const runReady = (() => {
    let next = 0;
    return (all) => {
      const jobs = w.movie_jobs(m);
      while (next < jobs && (all || w.movie_job_ready(m, next))) w.movie_job(m, next++);
    };
  })();
  try {
    const bytes = await readEntry(job.entry);
    sourcePtr = copyIn(bytes);
    if (job.source.acb) {
      const hca = w.acb_cue(sourcePtr, bytes.length, job.source.cue);
      if (!hca) throw new Error('no cue ' + job.source.cue + ' in ' + job.source.acb);
      audio = w.hca_decode(hca, w.acb_cue_size());
      if (!audio) throw new Error('cannot decode cue ' + job.source.cue);
      // Black pictures as long as the sound (tgenc.c: the same double sums).
      const count = Math.trunc(w.audio_samples(audio) * 30000 / (1001.0 * w.audio_rate(audio)));
      mem().fill(0, rgb, rgb + 256 * 448 * 3);
      for (let i = 0; i < count; i++) w.movie_scan(m, rgb);
      if (w.movie_plan(m)) throw new Error('no streaming plan');
      for (let i = 0; i < count; i++) w.movie_feed(m, rgb);
      runReady(true);
    } else {
      u = w.usm_parse(sourcePtr, bytes.length);
      if (!u) throw new Error('not a USM movie');
      const W = w.usm_width(u), H = w.usm_height(u);
      const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
      planes = [w.tg_malloc(W * H), w.tg_malloc(cw * ch), w.tg_malloc(cw * ch)];
      scaler = w.scaler_new(W, H);
      const config = await decoderConfig(W, H);
      const n = w.usm_frames(u);
      const scale = (W, cw) => w.scale(scaler, planes[0], W, planes[1], cw, planes[2], cw, rgb);
      await decodeAll(u, config, planes, (W, cw) => { scale(W, cw); w.movie_scan(m, rgb); },
        (d) => post({ type: 'progress', name: job.name, phase: 1, done: d, total: n }));
      if (w.movie_plan(m)) throw new Error('no streaming plan');
      await decodeAll(u, config, planes, (W, cw) => { scale(W, cw); w.movie_feed(m, rgb); runReady(false); },
        (d) => post({ type: 'progress', name: job.name, phase: 2, done: d, total: n }));
      runReady(true);
      const hn = w.usm_hca_size(u);
      if (hn) {
        audio = w.hca_decode(w.usm_hca(u), hn);
        if (!audio) throw new Error('cannot decode the HCA sound');
      }
      gain = CLIP_GAIN;
    }
    post({ type: 'progress', name: job.name, phase: 3, done: 0, total: 1 });
    const out = w.movie_finish(m, audio, gain);
    if (!out) throw new Error('sound or packing failed');
    const size = w.result_size();
    const crc = (w.crc32(out, size, 0) >>> 0).toString(16).padStart(8, '0');
    const data = mem().slice(out, out + size);
    w.tg_free(out);
    return { data, crc };
  } finally {
    if (audio) w.audio_free(audio);
    if (u) w.usm_free(u);
    if (scaler) w.scaler_free(scaler);
    for (const p of planes) w.tg_free(p);
    if (sourcePtr) w.tg_free(sourcePtr);
    w.tg_free(rgb);
    w.movie_free(m);
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  const post = (x) => self.postMessage(x);
  if (msg.type === 'init') {
    // A compiled WebAssembly.Module from the page: instantiate() gives the Instance.
    const instance = await WebAssembly.instantiate(msg.wasm, {});
    w = instance.exports;
    w.adpcm_init();
    post({ type: 'ready' });
    return;
  }
  if (msg.type === 'build') {
    const t0 = performance.now();
    try {
      const { data, crc } = await buildMovie(msg.job, post);
      post({ type: 'done', name: msg.job.name, crc, seconds: (performance.now() - t0) / 1000, data }, [data.buffer]);
    } catch (e) {
      post({ type: 'failed', name: msg.job.name, error: String(e && e.message || e), code: e && e.code });
    }
  }
};
