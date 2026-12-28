import { decodeTiff, readTiffMeta } from './tiff.js?v=db6a6757';
import { Registrar, toGray } from './register.js?v=db6a6757';
import { composeStrips, encode } from './compose.js?v=db6a6757';

let reg = null;
const acks = new Map();
let ackId = 0;

async function decode(file) {
  const buf = await file.arrayBuffer();
  const b = new Uint8Array(buf);
  if ((b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) return { ...(await decodeTiff(buf)), meta: readTiffMeta(buf) };
  const bmp = await createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const { width, height } = bmp;
  const c = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  c.drawImage(bmp, 0, 0);
  bmp.close();
  const s = c.getImageData(0, 0, width, height).data;
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, d = 0; i < s.length; i += 4) { data[d++] = s[i]; data[d++] = s[i + 1]; data[d++] = s[i + 2]; }
  return { width, height, channels: 3, bits: 8, data, meta: { umpp: null, umppSource: '', stage: null } };
}

// 画面表示用の縮小版（保存には使わない）
function shrink(im, d) {
  const { width: w, channels: ch, data } = im;
  const W = Math.floor(w / d), H = Math.floor(im.height / d), n = d * d;
  const out = new data.constructor(W * H * ch);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < ch; c++) {
    let s = 0;
    for (let j = 0; j < d; j++) for (let i = 0, p = ((y * d + j) * w + x * d) * ch + c; i < d; i++, p += ch) s += data[p];
    out[(y * W + x) * ch + c] = s / n + 0.5;
  }
  return { w: W, h: H, data: out };
}

function toBitmap(w, h, ch, data, [lo, hi]) {
  const im = new ImageData(w, h), o = im.data, f = 255 / (hi - lo || 1);
  const g = ch === 3 ? 1 : 0, b = ch === 3 ? 2 : 0;
  for (let i = 0, p = 0; p < o.length; p += 4, i += ch) {
    o[p] = (data[i] - lo) * f;
    o[p + 1] = (data[i + g] - lo) * f;
    o[p + 2] = (data[i + b] - lo) * f;
    o[p + 3] = 255;
  }
  return createImageBitmap(im);
}

// 各処理は [結果, 所有権ごと渡すバッファ] を返す
const handlers = {
  async load({ file }) {
    const im = await decode(file);
    const long = Math.max(im.width, im.height), div = Math.max(1, Math.ceil(long / 1000));
    const g = toGray(im, div), sm = shrink(im, Math.max(1, Math.ceil(long / 480)));
    let max = 0, min = 65535;
    if (im.bits === 16) for (const v of sm.data) { if (v > max) max = v; if (v < min) min = v; }
    return [{ width: im.width, height: im.height, channels: im.channels, bits: im.bits, ...im.meta, div, ...g, small: sm, max, min }, [g.gray.buffer, sm.data.buffer]];
  },
  async bitmap({ w, h, channels, data, win }) {
    const b = await toBitmap(w, h, channels, data, win);
    return [b, [b]];
  },
  async full({ file, win }) {
    const im = await decode(file), b = await toBitmap(im.width, im.height, im.channels, im.data, win);
    return [b, [b]];
  },
  init({ tiles, div }) {
    reg = new Registrar(tiles, div);
    return [reg.guessFromStage(), []];
  },
  guess(_, prog) {
    return [reg.guessFromImages(prog), []];
  },
  align({ cells, steps }, prog) {
    let score = null;
    if (!steps) {
      const e = reg.evaluate(cells);
      steps = e.steps; score = e.score;
      reg.cache.clear();
    }
    return [{ ...reg.align(cells, steps, prog), score }, []];
  },
  async save({ files, format, job }, prog, id) {
    const send = (chunk) => new Promise((ok, ng) => {
      const k = ++ackId;
      acks.set(k, { ok, ng });
      postMessage({ id, chunk, ack: k });
    });
    const strips = composeStrips({ ...job, getTile: async (i) => (await decode(files[i])).data });
    const counted = (async function* () {
      let y = 0;
      for await (const s of strips) { yield s; y += 64; prog(Math.min(1, y / job.out.h)); }
    })();
    let parts = [], size = 0;
    const flush = async () => {
      if (!size) return;
      const u = new Uint8Array(size);
      let p = 0;
      for (const q of parts) { u.set(q, p); p += q.length; }
      parts = []; size = 0;
      await send(u);
    };
    const info = { w: job.out.w, h: job.out.h, channels: job.channels, bits: job.bits, umpp: job.umpp };
    await encode(format, info, counted, async (u) => { parts.push(u); size += u.length; if (size > 8e6) await flush(); });
    await flush();
    return [true, []];
  },
};

onmessage = async ({ data: m }) => {
  if (m.ack) {
    const a = acks.get(m.ack);
    acks.delete(m.ack);
    if (m.error) a.ng(new Error(m.error)); else a.ok();
    return;
  }
  let last = 0;
  const prog = (p) => { const t = performance.now(); if (t - last > 60) { last = t; postMessage({ id: m.id, progress: p }); } };
  try {
    const [r, tr] = await handlers[m.type](m, prog, m.id);
    postMessage({ id: m.id, result: r }, tr);
  } catch (e) { postMessage({ id: m.id, error: e.message || String(e) }); }
};
