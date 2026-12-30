import { decodeTiff, readTiffMeta } from './tiff.js?v=712542b2';
import { Registrar, toGray } from './register.js?v=712542b2';
import { composeStrips, cutOut, encode, reduceStrips } from './compose.js?v=712542b2';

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

// 選んだ形式・縮小に合わせて、書き出す行と画像の情報を作る。JPEG は 8bit なので、16bit の画像は表示と同じ明るさの範囲に直す
function output(strips, w, h, { channels, bits, win, umpp }, format, f, quality) {
  const tone = format === 'jpeg' && bits === 16 ? win : null;
  return {
    info: { w: Math.ceil(w / f), h: Math.ceil(h / f), channels, bits: tone ? 8 : bits, umpp: umpp && umpp * f, quality },
    strips: reduceStrips(strips, { w, channels, bits, f, win: tone }),
  };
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
  // 何枚かを実際に圧縮して、保存後の1画素あたりのバイト数を見積もる。rects は各画像のうち使う範囲（トリミング時）
  async estimate({ files, rects, format, shrink: f, quality, win }) {
    let bytes = 0, px = 0;
    for (const [i, file] of files.entries()) {
      const im = await decode(file), r = rects?.[i] || { x: 0, y: 0, w: im.width, h: im.height };
      const data = rects ? cutOut(im, r) : im.data;
      const { info, strips } = output((async function* () { yield data; })(), r.w, r.h, { channels: im.channels, bits: im.bits, win, umpp: null }, format, f, quality);
      await encode(format, info, strips, async (u) => { bytes += u.length; });
      px += info.w * info.h;
    }
    return [bytes / px, []];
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
    const { info, strips: small } = output(counted, job.out.w, job.out.h, job, format, job.shrink, job.quality);
    await encode(format, info, small, async (u) => { parts.push(u); size += u.length; if (size > 8e6) await flush(); });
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
