import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeTiff, readTiffMeta } from '../js/tiff.js';
import { Registrar, cellOf, neighbours, toGray } from '../js/register.js';
import { composeStrips, cutOut, encode, reduceStrips, tiffHeader } from '../js/compose.js';

// 再現性のある乱数で作った模様から、重なりのある画像を切り出す
function scene(w, h) {
  let s = 7; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const v = new Float32Array(w * h).fill(200);
  for (let k = 0; k < (w * h) / 500; k++) {
    const cx = rnd() * w, cy = rnd() * h, r = 4 + rnd() * 16, a = rnd() * 120 - 80;
    for (let y = Math.max(0, cy - r | 0); y < Math.min(h, cy + r); y++) for (let x = Math.max(0, cx - r | 0); x < Math.min(w, cx + r); x++) if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) v[y * w + x] += a;
  }
  return Uint8Array.from(v, (q) => Math.max(0, Math.min(255, q)));
}
const TW = 240, TH = 180;
function cut(rows, cols, n, order, stepX, stepY, jit = (i) => 0) {
  const W = stepX * cols + TW + 20, H = stepY * rows + TH + 20, S = scene(W, H), tiles = [], truth = [];
  for (let i = 0; i < n; i++) {
    const { r, c } = cellOf(i, rows, cols, order), x0 = 8 + c * stepX + jit(i), y0 = 8 + r * stepY + jit(i + 3), data = new Uint8Array(TW * TH);
    for (let y = 0; y < TH; y++) data.set(S.subarray((y0 + y) * W + x0, (y0 + y) * W + x0 + TW), y * TW);
    const im = { width: TW, height: TH, channels: 1, bits: 8, data };
    tiles.push({ ...im, ...toGray(im, 1) }); truth.push({ x: x0, y: y0 });
  }
  return { tiles, truth };
}

for (const [name, rows, cols, n, order] of [
  ['横・折り返し', 3, 4, 12, { byCol: false, snake: true, right: false, bottom: false }],
  ['縦・毎回同じ端・右下から', 4, 3, 12, { byCol: true, snake: false, right: true, bottom: true }],
  ['最後の行が短い', 3, 4, 11, { byCol: false, snake: true, right: false, bottom: false }],
]) test(`並び方と位置を画像だけから復元する: ${name}`, () => {
  const { tiles, truth } = cut(rows, cols, n, order, 190, 140, (i) => ((i * 5) % 7) - 3);
  const g = new Registrar(tiles, 1), best = g.guessFromImages()[0];
  assert.deepEqual([best.rows, best.cols], [rows, cols]);
  assert.deepEqual(best.order, order);
  const { pos } = g.align(tiles.map((_, i) => cellOf(i, rows, cols, order)), best.steps);
  pos.forEach((p, i) => { assert.ok(Math.abs(p.x - pos[0].x - truth[i].x + truth[0].x) <= 1); assert.ok(Math.abs(p.y - pos[0].y - truth[i].y + truth[0].y) <= 1); });
});

const collect = async (fmt, info, strips) => { const a = []; await encode(fmt, info, strips, async (u) => { a.push(Buffer.from(u)); }); const b = Buffer.concat(a); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };

for (const bits of [8, 16]) test(`合成した画素が元の画素と一致し、縮尺も残る: ${bits} bit`, async () => {
  const A = bits === 16 ? Uint16Array : Uint8Array, W = 150, h = 100, k = bits === 16 ? 200 : 1, S = Array.from({ length: W * h * 3 }, (_, i) => ((i * 31) % 251) * k);
  const pos = [{ x: 0, y: 0 }, { x: 50, y: 0 }], tile = (x0) => { const t = new A(100 * 100 * 3); for (let y = 0; y < 100; y++) t.set(S.slice((y * W + x0) * 3, (y * W + x0 + 100) * 3), y * 300); return t; };
  const out = { x: 0, y: 0, w: 150, h: 130 };
  const strips = composeStrips({ size: { w: 100, h: 100 }, pos, channels: 3, bits, out, band: 20, bg: 255, white: 255, getTile: async (i) => tile(pos[i].x) });
  const buf = await collect('tiff', { w: 150, h: 130, channels: 3, bits, umpp: 0.755 }, strips), im = await decodeTiff(buf);
  assert.deepEqual([im.width, im.height, im.bits], [150, 130, bits]);
  assert.deepEqual([...im.data.subarray(0, S.length)], S);
  assert.ok(im.data.subarray(S.length).every((v) => v === 255));
  assert.ok(Math.abs(readTiffMeta(buf).umpp - 0.755) < 1e-6);
});

test('トリミングした範囲は全体の同じ場所と一致し、範囲の外は余白になる', async () => {
  const tiles = [0, 1, 2, 3].map((k) => Uint8Array.from({ length: 100 * 80 }, (_, i) => (i * 7 + k * 53) % 250));
  const pos = [{ x: 0, y: 0 }, { x: 85, y: 2 }, { x: 1, y: 66 }, { x: 86, y: 68 }];
  const make = async (out, clip) => {
    const got = [];
    for await (const s of composeStrips({ size: { w: 100, h: 80 }, pos, channels: 1, bits: 8, out, clip, band: 10, bg: 255, white: 255, getTile: async (i) => tiles[i] })) got.push(...s);
    return got;
  };
  const all = { x: 0, y: 0, w: 186, h: 148 }, clip = { x: 60, y: 31, w: 70, h: 80 }, out = { x: 50, y: 31, w: 90, h: 100 };
  const whole = await make(all), part = await make(out, clip);
  assert.equal(part.length, out.w * out.h);
  for (let y = 0; y < out.h; y++) for (let x = 0; x < out.w; x++) {
    const X = x + out.x, Y = y + out.y, inside = X >= clip.x && X < clip.x + clip.w && Y < clip.y + clip.h;
    assert.equal(part[y * out.w + x], inside ? whole[Y * all.w + X] : 255);
  }
});

test('画像の一部だけを取り出す', () => {
  const im = { width: 4, channels: 1, data: Uint8Array.from({ length: 12 }, (_, i) => i) };
  assert.deepEqual([...cutOut(im, { x: 1, y: 1, w: 2, h: 2 })], [5, 6, 9, 10]);
});

test('BigTIFF のヘッダを読み戻せる', async () => {
  const hd = tiffHeader({ w: 4, h: 3, channels: 1, bits: 8, umpp: null }, 64, true), b = new Uint8Array(hd.length + 12);
  b.set(hd); b.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], hd.length);
  assert.deepEqual([...(await decodeTiff(b.buffer)).data], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('隣接関係', () => { assert.equal(neighbours(Array.from({ length: 90 }, (_, i) => cellOf(i, 10, 9, { snake: true }))).length, 161); });

test('縮小は f×f の平均になり、端数も残る', async () => {
  const src = Uint8Array.from({ length: 5 * 5 }, (_, i) => i * 10);
  const got = [];
  for await (const s of reduceStrips((async function* () { yield src.subarray(0, 15); yield src.subarray(15); })(), { w: 5, channels: 1, bits: 8, f: 2 })) got.push(...s);
  assert.deepEqual(got, [30, 50, 65, 130, 150, 165, 205, 225, 240]);
});

test('16bit を JPEG 用の 8bit に直す', async () => {
  const got = [];
  for await (const s of reduceStrips((async function* () { yield Uint16Array.of(100, 600, 1100, 5000); })(), { w: 4, channels: 1, bits: 16, f: 1, win: [100, 1100] })) got.push(...s);
  assert.deepEqual(got, [0, 128, 255, 255]);
});

test('JPEG の大きさと上限', async () => {
  const b = new Uint8Array(await collect('jpeg', { w: 33, h: 17, channels: 3, bits: 8, umpp: 0.755, quality: 80 }, (async function* () { yield new Uint8Array(33 * 17 * 3).fill(200); })()));
  const i = b.findIndex((v, k) => v === 0xff && b[k + 1] === 0xc0);
  assert.deepEqual([(b[i + 5] << 8) | b[i + 6], (b[i + 7] << 8) | b[i + 8]], [17, 33]);
  assert.deepEqual([...b.slice(-2)], [0xff, 0xd9]);
  await assert.rejects(encode('jpeg', { w: 70000, h: 1, channels: 1, quality: 80 }, [], async () => {}), /65,535/);
});
