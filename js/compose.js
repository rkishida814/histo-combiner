// 原寸での合成と書き出し。合成は1画素を1画素として写す。縮小と JPEG は、保存時に選んだときだけ使う。
import { encodeJpeg } from './jpeg.js?v=712542b2';

/**
 * 上から帯状に合成して渡す（全体を一度にメモリへ載せない）。
 * o: { size:{w,h}, pos, channels, bits, out:{x,y,w,h}, clip, band, bg, white, overlay, getTile(i) }
 * clip は画像を写す範囲（トリミング）。out のうち clip の外は余白の色になる。省くと out と同じ
 */
export async function* composeStrips(o, stripRows = 64) {
  const { size: { w: TW, h: TH }, pos, channels: ch, out, band, clip = out } = o;
  const L = Math.max(out.x, clip.x), R = Math.min(out.x + out.w, clip.x + clip.w), U = Math.max(out.y, clip.y), D = Math.min(out.y + out.h, clip.y + clip.h);
  const Arr = o.bits === 16 ? Uint16Array : Uint8Array;
  const held = new Map();
  for (let y0 = 0; y0 < out.h; y0 += stripRows) {
    const rows = Math.min(stripRows, out.h - y0), buf = new Arr(out.w * rows * ch).fill(o.bg);
    const top = y0 + out.y, bot = top + rows, act = [];
    for (let i = 0; i < pos.length; i++) {
      if (pos[i].y < Math.min(bot, D) && pos[i].y + TH > Math.max(top, U) && pos[i].x < R && pos[i].x + TW > L) { if (!held.has(i)) held.set(i, await o.getTile(i)); act.push(i); }
      else if (held.has(i)) held.delete(i);
    }
    for (let r = 0; r < rows; r++) {
      const Y = top + r;
      if (Y < U || Y >= D) continue;
      const line = act.filter((i) => pos[i].y <= Y && Y < pos[i].y + TH);
      if (!line.length) continue;
      const cuts = new Set();
      for (const i of line) { cuts.add(clamp(pos[i].x, L, R)); cuts.add(clamp(pos[i].x + TW, L, R)); }
      const xs = [...cuts].sort((a, b) => a - b);
      for (let s = 0; s + 1 < xs.length; s++) {
        const a = xs[s], b = xs[s + 1], cov = line.filter((i) => pos[i].x <= a && b <= pos[i].x + TW);
        if (!cov.length) continue;
        const d = (r * out.w + a - out.x) * ch;
        if (cov.length === 1) {
          const i = cov[0], p = ((Y - pos[i].y) * TW + a - pos[i].x) * ch;
          buf.set(held.get(i).subarray(p, p + (b - a) * ch), d);
        } else blend(buf, d, a, b, Y, cov, held, pos, TW, TH, ch, band);
      }
    }
    if (o.overlay) stamp(buf, o, top, rows, ch);
    yield buf;
  }
}

/** 画像 im から r の範囲の画素だけを取り出す */
export function cutOut({ width: w, channels: ch, data }, r) {
  const out = new data.constructor(r.w * r.h * ch);
  for (let y = 0; y < r.h; y++) { const p = ((r.y + y) * w + r.x) * ch; out.set(data.subarray(p, p + r.w * ch), y * r.w * ch); }
  return out;
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 各画素では中心が最も近い画像を採用する。境目は隣り合う画像の中間線になり、
// その線をまたぐ band px の幅だけを混ぜる。それ以外は元の画素のまま。
function blend(buf, d, a, b, Y, cov, held, pos, TW, TH, ch, band) {
  const k = cov.length, src = cov.map((i) => held.get(i)), e = new Float64Array(k), wt = new Float64Array(k);
  const p = cov.map((i) => ((Y - pos[i].y) * TW + a - pos[i].x) * ch);
  const ox = cov.map((i) => pos[i].x), ly = cov.map((i) => Y - pos[i].y);
  const sep = cov.map((i) => cov.map((j) => 2 * Math.hypot(pos[i].x - pos[j].x, pos[i].y - pos[j].y) || 1));
  const half = band / 2;
  for (let X = a; X < b; X++, d += ch) {
    let best = 0;
    for (let j = 0; j < k; j++) {
      const u = X - ox[j] - (TW - 1) / 2, v = ly[j] - (TH - 1) / 2;
      e[j] = u * u + v * v;
      if (e[j] < e[best]) best = j;
    }
    let sum = 0, n = 0;
    if (half > 0) for (let j = 0; j < k; j++) {
      // 重なりが band より狭いときも、画像の端で段差が出ないようにする
      const q = X - ox[j], edge = Math.min(q, TW - 1 - q, ly[j], TH - 1 - ly[j]) + 1;
      const w = Math.min(j === best ? half : half - (e[j] - e[best]) / sep[best][j], edge);
      wt[j] = w > 0 ? w : 0;
      if (w > 0) { sum += w; n++; }
    }
    if (n < 2) for (let c = 0; c < ch; c++) buf[d + c] = src[best][p[best] + c];
    else for (let c = 0; c < ch; c++) { let v = 0; for (let j = 0; j < k; j++) if (wt[j]) v += wt[j] * src[j][p[j] + c]; buf[d + c] = v / sum + 0.5; }
    for (let j = 0; j < k; j++) p[j] += ch;
  }
}

function stamp(buf, o, top, rows, ch) {
  const { x, y, w, h, alpha, color } = o.overlay, v = color === 'white' ? o.white : 0;
  for (let r = Math.max(0, y - top); r < Math.min(rows, y + h - top); r++) for (let i = 0; i < w; i++) {
    const X = x + i - o.out.x;
    if (X < 0 || X >= o.out.w) continue;
    const al = alpha[(top + r - y) * w + i];
    if (!al) continue;
    const d = (r * o.out.w + X) * ch;
    for (let c = 0; c < ch; c++) buf[d + c] = buf[d + c] + ((v - buf[d + c]) * al) / 255 + 0.5;
  }
}

/** 無圧縮 TIFF のヘッダ。この後ろに画素をそのまま並べる。4GB を超えるときは BigTIFF */
export function tiffHeader({ w, h, channels: ch, bits, umpp }, rps = 64, forceBig = false) {
  const n = Math.ceil(h / rps), rowBytes = (w * ch * bits) / 8, total = rowBytes * h;
  const big = forceBig || total + n * 16 + 1024 > 0xffffffff;
  const T = [], SHORT = 3, LONG = 4, RAT = 5, L8 = big ? 16 : 4;
  const add = (tag, type, vals) => T.push({ tag, type, vals });
  const f = umpp ? 1e4 / umpp : 1, den = f > 4e6 ? 1 : f > 4e3 ? 1000 : 1e5;
  const software = [...new TextEncoder().encode('histo-combiner\0')];
  add(256, LONG, [w]); add(257, LONG, [h]);
  add(258, SHORT, Array(ch).fill(bits)); add(259, SHORT, [1]); add(262, SHORT, [ch === 3 ? 2 : 1]);
  add(273, L8, Array(n).fill(0)); add(277, SHORT, [ch]); add(278, LONG, [rps]);
  add(279, L8, Array.from({ length: n }, (_, i) => rowBytes * Math.min(rps, h - i * rps)));
  add(282, RAT, [[Math.round(f * den), den]]); add(283, RAT, [[Math.round(f * den), den]]);
  add(284, SHORT, [1]); add(296, SHORT, [umpp ? 3 : 1]); add(305, 2, software);
  const SZ = { 2: 1, 3: 2, 4: 4, 5: 8, 16: 8 }, inl = big ? 8 : 4;
  const head = big ? 16 : 8, ifd = (big ? 16 : 6) + T.length * (big ? 20 : 12);
  let ext = head + ifd;
  for (const t of T) { t.len = SZ[t.type] * t.vals.length; if (t.len > inl) { ext += ext % 8 ? 8 - (ext % 8) : 0; t.at = ext; ext += t.len; } }
  const start = Math.ceil(ext / 16) * 16;
  T.find((t) => t.tag === 273).vals = Array.from({ length: n }, (_, i) => start + rowBytes * rps * i);
  const u8 = new Uint8Array(start), dv = new DataView(u8.buffer);
  dv.setUint16(0, 0x4949);
  const ptr = (o, v) => (big ? dv.setBigUint64(o, BigInt(v), true) : dv.setUint32(o, v, true));
  if (big) { dv.setUint16(2, 43, true); dv.setUint16(4, 8, true); ptr(8, 16); ptr(16, T.length); }
  else { dv.setUint16(2, 42, true); ptr(4, 8); dv.setUint16(8, T.length, true); }
  let p = head + (big ? 8 : 2);
  for (const t of T) {
    dv.setUint16(p, t.tag, true); dv.setUint16(p + 2, t.type, true); ptr(p + 4, t.vals.length);
    let q = p + (big ? 12 : 8);
    if (t.at) { ptr(q, t.at); q = t.at; }
    for (const v of t.vals) {
      if (t.type === 2) dv.setUint8(q, v); else if (t.type === 3) dv.setUint16(q, v, true); else if (t.type === 4) dv.setUint32(q, v, true);
      else if (t.type === 16) dv.setBigUint64(q, BigInt(v), true); else { dv.setUint32(q, v[0], true); dv.setUint32(q + 4, v[1], true); }
      q += SZ[t.type];
    }
    p += big ? 20 : 12;
  }
  return u8;
}

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function chunk(type, data) {
  const u = new Uint8Array(data.length + 12), dv = new DataView(u.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) u[4 + i] = type.charCodeAt(i);
  u.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < u.length - 4; i++) c = CRC[(c ^ u[i]) & 255] ^ (c >>> 8);
  dv.setUint32(u.length - 4, (c ^ 0xffffffff) >>> 0);
  return u;
}

const bytes = (a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/**
 * 縦横を 1/f に縮める（f×f 画素の平均）。win を渡すと、その明るさの範囲を 0〜255 に直して 8bit にする。
 * 右端・下端の端数は、残っている画素だけで平均する
 */
export async function* reduceStrips(strips, { w, channels: ch, bits, f = 1, win = null }) {
  if (f === 1 && !win) { yield* strips; return; }
  const W = Math.ceil(w / f), Arr = bits === 16 && !win ? Uint16Array : Uint8Array;
  const lo = win ? win[0] : 0, k = win ? 255 / (win[1] - win[0] || 1) : 1, top = win ? 255 : 65535;
  const acc = new Float64Array(W * ch), nx = Float64Array.from({ length: W }, (_, x) => Math.min(f, w - x * f));
  let n = 0;
  const row = (out, o) => {
    for (let x = 0, i = 0; x < W; x++) for (let c = 0; c < ch; c++, i++) out[o + i] = Math.max(0, Math.min(top, (acc[i] / (nx[x] * n) - lo) * k)) + 0.5;
    acc.fill(0); n = 0;
  };
  for await (const s of strips) {
    const rows = s.length / (w * ch), out = new Arr(Math.floor((n + rows) / f) * W * ch);
    let o = 0, p = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < W; x++) for (let j = nx[x]; j > 0; j--) for (let c = 0; c < ch; c++) acc[x * ch + c] += s[p++];
      if (++n === f) { row(out, o); o += W * ch; }
    }
    if (out.length) yield out;
  }
  if (n) { const out = new Arr(W * ch); row(out, 0); yield out; }
}

/** strips を書き出す。write(Uint8Array) は順番に待つ */
export async function encode(format, info, strips, write) {
  if (format === 'jpeg') { await encodeJpeg(info, strips, write); return; }
  if (format === 'tiff') {
    await write(tiffHeader(info));
    for await (const s of strips) await write(bytes(s));
    return;
  }
  const { w, h, channels: ch, bits, umpp } = info;
  await write(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  const ih = new DataView(new ArrayBuffer(13));
  ih.setUint32(0, w); ih.setUint32(4, h); ih.setUint8(8, bits); ih.setUint8(9, ch === 3 ? 2 : 0);
  await write(chunk('IHDR', new Uint8Array(ih.buffer)));
  if (umpp) { const ph = new DataView(new ArrayBuffer(9)), v = Math.round(1e6 / umpp); ph.setUint32(0, v); ph.setUint32(4, v); ph.setUint8(8, 1); await write(chunk('pHYs', new Uint8Array(ph.buffer))); }
  const cs = new CompressionStream('deflate'), wr = cs.writable.getWriter();
  const feed = (async () => {
    const bpp = (ch * bits) / 8, rb = w * bpp;
    for await (const s of strips) {
      const src = bytes(s);
      if (bits === 16) for (let i = 0; i < src.length; i += 2) { const v = src[i]; src[i] = src[i + 1]; src[i + 1] = v; }
      const n = src.length / rb, f = new Uint8Array(n * (rb + 1));
      for (let r = 0; r < n; r++) {
        let d = r * (rb + 1), p = r * rb;
        f[d++] = 1;
        for (let i = 0; i < rb; i++, p++) f[d++] = i < bpp ? src[p] : src[p] - src[p - bpp];
      }
      await wr.ready;
      await wr.write(f);
    }
    await wr.close();
  })();
  feed.catch((e) => wr.abort(e).catch(() => {}));
  const rd = cs.readable.getReader();
  try {
    for (;;) { const { done, value } = await rd.read(); if (done) break; await write(chunk('IDAT', value)); }
  } finally { await feed; }
  await write(chunk('IEND', new Uint8Array(0)));
}
