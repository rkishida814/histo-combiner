// JPEG（ベースライン）の書き出し。行を受け取りながら少しずつ書くので、キャンバスの大きさの上限に当たらない。
const ZZ = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
// 規格書（ITU-T T.81 附属書 K）の量子化表とハフマン表
const QY = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const QC = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, ...Array(32).fill(99)];
const hex = (s) => s.match(/../g).map((x) => parseInt(x, 16));
const DC_Y = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], hex('000102030405060708090a0b')];
const DC_C = [[0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], hex('000102030405060708090a0b')];
const AC_Y = [[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125], hex('01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa')];
const AC_C = [[0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119], hex('0001020311040521310612415107617113223281081442 91a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa'.replace(' ', ''))];

function codes([bits, vals]) {
  const code = new Uint16Array(256), len = new Uint8Array(256);
  let c = 0, k = 0;
  for (let i = 0; i < 16; i++) { for (let j = 0; j < bits[i]; j++) { code[vals[k]] = c++; len[vals[k++]] = i + 1; } c <<= 1; }
  return { code, len };
}

const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.541196100, 0.275899379];
function fdct(b) {
  for (const [n, s] of [[8, 1], [1, 8]]) for (let i = 0, p = 0; i < 8; i++, p += n) {
    const a0 = b[p], a1 = b[p + s], a2 = b[p + 2 * s], a3 = b[p + 3 * s], a4 = b[p + 4 * s], a5 = b[p + 5 * s], a6 = b[p + 6 * s], a7 = b[p + 7 * s];
    const t0 = a0 + a7, t7 = a0 - a7, t1 = a1 + a6, t6 = a1 - a6, t2 = a2 + a5, t5 = a2 - a5, t3 = a3 + a4, t4 = a3 - a4;
    const e0 = t0 + t3, e3 = t0 - t3, e1 = t1 + t2, e2 = t1 - t2, z1 = (e2 + e3) * 0.707106781;
    b[p] = e0 + e1; b[p + 4 * s] = e0 - e1; b[p + 2 * s] = e3 + z1; b[p + 6 * s] = e3 - z1;
    const o0 = t4 + t5, o1 = t5 + t6, o2 = t6 + t7, z5 = (o0 - o2) * 0.382683433;
    const z2 = 0.541196100 * o0 + z5, z4 = 1.306562965 * o2 + z5, z3 = o1 * 0.707106781, y1 = t7 + z3, y2 = t7 - z3;
    b[p + 5 * s] = y2 + z2; b[p + 3 * s] = y2 - z2; b[p + s] = y1 + z4; b[p + 7 * s] = y1 - z4;
  }
}

/** info: { w, h, channels, umpp, quality }。strips は 8bit の行の集まり。90 以上は色も間引かない（4:4:4）、それ未満は 4:2:0 */
export async function encodeJpeg({ w, h, channels: ch, umpp, quality }, strips, write) {
  if (w > 65535 || h > 65535) throw new Error('JPEG は縦横 65,535 画素までです。画素数を減らすか、TIFF か PNG を選んでください');
  const sub = ch === 3 && quality < 90 ? 2 : 1, M = 8 * sub;
  const sc = quality < 50 ? 5000 / quality : 200 - 2 * quality;
  const qt = [QY, QC].slice(0, ch === 3 ? 2 : 1).map((q) => q.map((v) => Math.max(1, Math.min(255, Math.floor((v * sc + 50) / 100)))));
  const div = qt.map((q) => Float64Array.from(q, (v, i) => 1 / (v * AAN[i >> 3] * AAN[i & 7] * 8)));

  const hd = [0xff, 0xd8], u16 = (v) => [v >> 8, v & 255], seg = (m, d) => hd.push(0xff, m, ...u16(d.length + 2), ...d);
  const dens = umpp ? Math.round(1e4 / umpp) : 0, ok = dens >= 1 && dens <= 65535; // 1cm あたりの画素数。欄に入らない細かさのときは下の COM だけに書く
  seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, ok ? 2 : 0, ...u16(ok ? dens : 1), ...u16(ok ? dens : 1), 0, 0]);
  if (umpp) seg(0xfe, [...new TextEncoder().encode(`histo-combiner ${Number(umpp.toPrecision(8))} um/pixel`)]);
  qt.forEach((q, i) => seg(0xdb, [i, ...ZZ.map((z) => q[z])]));
  seg(0xc0, [8, ...u16(h), ...u16(w), ch, ...(ch === 3 ? [1, sub * 17, 0, 2, 17, 1, 3, 17, 1] : [1, 17, 0])]);
  const tabs = ch === 3 ? [[0, DC_Y], [16, AC_Y], [1, DC_C], [17, AC_C]] : [[0, DC_Y], [16, AC_Y]];
  for (const [id, [b, v]] of tabs) seg(0xc4, [id, ...b, ...v]);
  seg(0xda, [ch, ...(ch === 3 ? [1, 0, 2, 17, 3, 17] : [1, 0]), 0, 63, 0]);
  await write(Uint8Array.from(hd));

  const huff = [[codes(DC_Y), codes(AC_Y)], [codes(DC_C), codes(AC_C)]];
  const W = Math.ceil(w / M) * M, planes = Array.from({ length: ch }, () => new Float32Array(W * M));
  const small = sub === 2 ? [1, 2].map(() => new Float32Array((W / 2) * 8)) : null;
  const blk = new Float64Array(64), qz = new Int32Array(64), pred = [0, 0, 0];
  let out = new Uint8Array(1 << 20), op = 0, acc = 0, nb = 0;
  const put = (v, n) => {
    acc = (acc << n) | v; nb += n; // nb は常に 8 未満から始まり、n は最大 16 なので 32bit に収まる
    while (nb >= 8) { const x = (acc >>> (nb - 8)) & 255; out[op++] = x; if (x === 255) out[op++] = 0; nb -= 8; }
    acc &= (1 << nb) - 1;
  };
  const coef = (v) => { const a = v < 0 ? -v : v, n = 32 - Math.clz32(a); return [n, v < 0 ? v + (1 << n) - 1 : v]; };
  const block = (src, stride, x, y, c) => {
    const t = c ? 1 : 0, d = div[t], [dc, ac] = huff[t];
    for (let j = 0, k = 0; j < 8; j++) for (let i = 0, p = (y + j) * stride + x; i < 8; i++) blk[k++] = src[p++];
    fdct(blk);
    let last = 0;
    for (let k = 0; k < 64; k++) { const z = ZZ[k], v = Math.round(blk[z] * d[z]); qz[k] = v; if (v && k) last = k; }
    let [n, v] = coef(qz[0] - pred[c]);
    pred[c] = qz[0];
    put(dc.code[n], dc.len[n]); if (n) put(v, n);
    let run = 0;
    for (let k = 1; k <= last; k++) {
      if (!qz[k]) { run++; continue; }
      while (run > 15) { put(ac.code[240], ac.len[240]); run -= 16; }
      [n, v] = coef(Math.max(-1023, Math.min(1023, qz[k])));
      const s = (run << 4) | n;
      put(ac.code[s], ac.len[s]); put(v, n);
      run = 0;
    }
    if (last < 63) put(ac.code[0], ac.len[0]);
  };
  const flushRow = async () => {
    if (small) for (let c = 0; c < 2; c++) {
      const p = planes[c + 1], q = small[c];
      for (let y = 0, d = 0; y < 16; y += 2) for (let x = 0, s = y * W; x < W; x += 2, s += 2) q[d++] = (p[s] + p[s + 1] + p[s + W] + p[s + W + 1]) / 4;
    }
    for (let x = 0; x < W; x += M) {
      if (op > out.length - 8192) { await write(out.slice(0, op)); op = 0; }
      if (small) {
        block(planes[0], W, x, 0, 0); block(planes[0], W, x + 8, 0, 0); block(planes[0], W, x, 8, 0); block(planes[0], W, x + 8, 8, 0);
        block(small[0], W / 2, x / 2, 0, 1); block(small[1], W / 2, x / 2, 0, 2);
      } else for (let c = 0; c < ch; c++) block(planes[c], W, x, 0, c);
    }
  };
  let r = 0;
  for await (const s of strips) for (let p = 0; p < s.length; r++) {
    if (r === M) { await flushRow(); r = 0; }
    const o = r * W;
    if (ch === 1) for (let x = 0; x < w; x++) planes[0][o + x] = s[p++] - 128;
    else for (let x = 0; x < w; x++) {
      const R = s[p++], G = s[p++], B = s[p++];
      planes[0][o + x] = 0.299 * R + 0.587 * G + 0.114 * B - 128;
      planes[1][o + x] = -0.168736 * R - 0.331264 * G + 0.5 * B;
      planes[2][o + x] = 0.5 * R - 0.418688 * G - 0.081312 * B;
    }
    for (const q of planes) q.fill(q[o + w - 1], o + w, o + W);
  }
  for (const q of planes) for (let y = r; y < M; y++) q.copyWithin(y * W, (r - 1) * W, r * W); // 端数は最後の行で埋める
  await flushRow();
  if (nb) put((1 << (8 - nb)) - 1, 8 - nb);
  out[op++] = 0xff; out[op++] = 0xd9;
  await write(out.slice(0, op));
}
