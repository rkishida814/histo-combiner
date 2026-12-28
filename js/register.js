// 並び方の推定と位置合わせ。DOM に触れない純粋な計算だけを置く。

/** order: { byCol, snake, right, bottom } = 縦に進むか / 折り返すか / 右から始まるか / 下から始まるか */
export function cellOf(i, rows, cols, o) {
  const len = o.byCol ? rows : cols;
  const line = Math.floor(i / len);
  let k = i % len;
  if (o.snake && line % 2) k = len - 1 - k;
  let r = o.byCol ? k : line, c = o.byCol ? line : k;
  if (o.right) c = cols - 1 - c;
  if (o.bottom) r = rows - 1 - r;
  return { r, c };
}

export const ORDERS = [];
for (const byCol of [false, true]) for (const snake of [true, false]) for (const bottom of [false, true]) for (const right of [false, true]) ORDERS.push({ byCol, snake, right, bottom });

export function neighbours(cells) {
  const at = new Map(cells.map((p, i) => [`${p.r},${p.c}`, i]));
  const out = [];
  cells.forEach((p, i) => {
    const h = at.get(`${p.r},${p.c + 1}`), v = at.get(`${p.r + 1},${p.c}`);
    if (h !== undefined) out.push({ a: i, b: h, axis: 0 });
    if (v !== undefined) out.push({ a: i, b: v, axis: 1 });
  });
  return out;
}

export function boxDown(src, w, h, d) {
  const W = Math.floor(w / d), H = Math.floor(h / d), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (let j = 0; j < d; j++) { let p = (y * d + j) * w + x * d; for (let i = 0; i < d; i++) s += src[p++]; }
    out[y * W + x] = s / (d * d);
  }
  return { w: W, h: H, d: out };
}

function withIntegral(im) {
  const { w, h, d } = im, S = new Float64Array((w + 1) * (h + 1)), Q = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let s = 0, q = 0;
    for (let x = 0; x < w; x++) {
      const v = d[y * w + x]; s += v; q += v * v;
      const k = (y + 1) * (w + 1) + x + 1;
      S[k] = S[k - w - 1] + s; Q[k] = Q[k - w - 1] + q;
    }
  }
  return Object.assign(im, { S, Q });
}
const rect = (I, w, x0, y0, x1, y1) => { const s = w + 1; return I[y1 * s + x1] - I[y0 * s + x1] - I[y1 * s + x0] + I[y0 * s + x0]; };

/** B を A に対して (dx,dy) ずらして置いたときの、重なり部分の正規化相互相関 */
function ncc(A, B, dx, dy, minStd, step = 1) {
  const x0 = Math.max(0, dx), y0 = Math.max(0, dy), x1 = Math.min(A.w, B.w + dx), y1 = Math.min(A.h, B.h + dy);
  const n = (x1 - x0) * (y1 - y0);
  if (x1 - x0 < 2 || y1 - y0 < 2) return 0;
  const sa = rect(A.S, A.w, x0, y0, x1, y1) / n, sb = rect(B.S, B.w, x0 - dx, y0 - dy, x1 - dx, y1 - dy) / n;
  const va = rect(A.Q, A.w, x0, y0, x1, y1) / n - sa * sa, vb = rect(B.Q, B.w, x0 - dx, y0 - dy, x1 - dx, y1 - dy) / n - sb * sb;
  if (va < minStd * minStd || vb < minStd * minStd) return 0;
  let s = 0, m = 0;
  const a = A.d, b = B.d;
  for (let y = y0; y < y1; y += step) {
    let p = y * A.w + x0, q = (y - dy) * B.w + x0 - dx;
    const e = p + x1 - x0;
    let t = 0;
    for (; p < e; p++, q++) t += (a[p] - sa) * (b[q] - sb);
    s += t; m += x1 - x0;
  }
  return s / m / Math.sqrt(va * vb);
}

function search(A, B, cx, cy, r, minStd, step) {
  let best = -2, bx = cx, by = cy;
  const n = 2 * r + 1, g = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const v = ncc(A, B, cx - r + i, cy - r + j, minStd, step);
    g[j * n + i] = v;
    if (v > best) { best = v; bx = i; by = j; }
  }
  const edge = bx === 0 || by === 0 || bx === n - 1 || by === n - 1;
  let sx = 0, sy = 0;
  if (!edge) {
    const para = (l, c, h) => { const q = l - 2 * c + h; return q < 0 ? Math.max(-0.5, Math.min(0.5, (l - h) / (2 * q))) : 0; };
    const k = by * n + bx;
    sx = para(g[k - 1], g[k], g[k + 1]); sy = para(g[k - n], g[k], g[k + n]);
  }
  return { x: cx - r + bx + sx, y: cy - r + by + sy, v: best, edge };
}

const median = (a) => { const s = [...a].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : 0; };

export class Registrar {
  /** tiles: [{ width, height, gw, gh, gray, stage }]、gray は原画像を 1/div に縮めた明るさ */
  constructor(tiles, div) {
    this.tiles = tiles; this.div = div; this.n = tiles.length;
    const { gw, gh } = tiles[0];
    this.fine = tiles.map((t) => ({ w: t.gw, h: t.gh, d: Float32Array.from(t.gray) }));
    // 全画像に共通する照明ムラを引く（枚数が少ないと組織そのものを引いてしまうので行わない）
    if (this.n >= 8) {
      const mean = new Float32Array(gw * gh);
      for (const f of this.fine) for (let i = 0; i < mean.length; i++) mean[i] += f.d[i] / this.n;
      for (const f of this.fine) for (let i = 0; i < mean.length; i++) f.d[i] -= mean[i];
    }
    const long = Math.max(gw, gh);
    this.dm = Math.max(1, Math.round(long / 240));
    this.dt = Math.max(1, Math.round(long / 96));
    this.mid = this.fine.map((f) => withIntegral(boxDown(f.d, f.w, f.h, this.dm)));
    this.thumb = this.fine.map((f) => withIntegral(boxDown(f.d, f.w, f.h, this.dt)));
    this.fine.forEach(withIntegral);
    const smp = [];
    for (const t of this.thumb) for (let i = 0; i < t.d.length; i += 7) smp.push(t.d[i]);
    smp.sort((a, b) => a - b);
    this.minStd = 0.008 * (smp[Math.floor(smp.length * 0.99)] - smp[Math.floor(smp.length * 0.01)]) || 1e-6;
    this.tex = this.thumb.map((t) => { const n = t.w * t.h, m = rect(t.S, t.w, 0, 0, t.w, t.h) / n; return Math.sqrt(Math.max(0, rect(t.Q, t.w, 0, 0, t.w, t.h) / n - m * m)); });
    this.cache = new Map();
  }

  // 「b は a の右（下）にある」と仮定したときの、全ずれ量に対する相関
  surface(a, b, axis) {
    const key = (a * this.n + b) * 2 + axis;
    let s = this.cache.get(key);
    if (s) return s;
    const { w, h } = this.thumb[0], L = axis ? h : w, C = axis ? w : h;
    const lo = Math.round(L * 0.3), hi = Math.round(L * 0.97), k = Math.max(2, Math.round(C * 0.07));
    s = new Float32Array((hi - lo + 1) * (2 * k + 1));
    let p = 0;
    for (let c = -k; c <= k; c++) for (let l = lo; l <= hi; l++) s[p++] = axis ? ncc(this.thumb[a], this.thumb[b], c, l, this.minStd) : ncc(this.thumb[a], this.thumb[b], l, c, this.minStd);
    Object.assign(s, { lo, k, nl: hi - lo + 1 });
    this.cache.set(key, s);
    return s;
  }

  // 隣り合う組の相関を足し合わせ、共通のずれ量を求める。1組ずつ見るより誤りにくい
  evaluate(cells) {
    const nb = neighbours(cells), res = { steps: [null, null], score: 0 };
    let sum = 0, cnt = 0;
    for (const axis of [0, 1]) {
      let ps = nb.filter((p) => p.axis === axis);
      if (!ps.length) continue;
      const total = ps.length;
      if (total > 40) {
        ps = ps.map((p) => ({ p, t: Math.min(this.tex[p.a], this.tex[p.b]) })).sort((x, y) => y.t - x.t).slice(0, Math.max(40, Math.ceil(total * 0.7)));
        const k = ps.length / 40; ps = Array.from({ length: 40 }, (_, i) => ps[Math.floor(i * k)].p);
      }
      let acc = null, used = 0;
      for (const p of ps) {
        const s = this.surface(p.a, p.b, axis);
        if (!acc) acc = Object.assign(new Float32Array(s.length), { lo: s.lo, k: s.k, nl: s.nl });
        let any = false;
        for (let i = 0; i < s.length; i++) { acc[i] += s[i]; if (s[i]) any = true; }
        if (any) used++;
      }
      if (!used) continue;
      let bi = 0;
      for (let i = 1; i < acc.length; i++) if (acc[i] > acc[bi]) bi = i;
      const f = this.dt * this.div, l = (acc.lo + (bi % acc.nl)) * f, c = (Math.floor(bi / acc.nl) - acc.k) * f;
      res.steps[axis] = axis ? { x: c, y: l } : { x: l, y: c };
      sum += (acc[bi] / used) * total; cnt += total;
    }
    res.score = cnt ? sum / cnt : 0;
    return res;
  }

  guessFromImages(onProgress = () => {}) {
    const n = this.n, exact = [], loose = [];
    for (let c = 1; c <= n; c++) { const r = Math.ceil(n / c); (n % c === 0 ? exact : loose).push([r, c]); }
    const seen = new Map(), out = [];
    const run = (dims, from, to) => {
      dims.forEach(([rows, cols], di) => {
        for (const o of ORDERS) {
          // 端数があるときは「最後の列（行）だけ短い」並びだけを試す
          const [R, C] = o.byCol && n % cols ? [cols, rows] : [rows, cols];
          const cells = Array.from({ length: n }, (_, i) => cellOf(i, R, C, o));
          const key = cells.map((p) => `${p.r},${p.c}`).join(';');
          if (seen.has(key)) continue;
          seen.set(key, 1);
          out.push({ rows: R, cols: C, order: o, ...this.evaluate(cells) });
        }
        onProgress(from + ((to - from) * (di + 1)) / dims.length);
      });
      out.sort((a, b) => b.score - a.score);
    };
    run(exact, 0, 0.8);
    if ((!out.length || out[0].score < 0.7) && n <= 150) run(loose, 0.8, 1);
    this.cache.clear();
    return out.slice(0, 6);
  }

  /** ステージ座標から格子を復元する。格子として読めなければ null */
  guessFromStage() {
    const st = this.tiles.map((t) => t.stage);
    if (this.n < 2 || st.some((s) => !s)) return null;
    const { width: W, height: H } = this.tiles[0];
    const axis = (v, tol) => {
      const s = [...v].sort((a, b) => a - b), g = [[s[0]]];
      for (let i = 1; i < s.length; i++) { if (s[i] - s[i - 1] > tol) g.push([]); g[g.length - 1].push(s[i]); }
      const c = g.map((q) => q.reduce((a, b) => a + b) / q.length);
      return { c, idx: v.map((x) => c.reduce((b, q, i) => (Math.abs(q - x) < Math.abs(c[b] - x) ? i : b), 0)), step: median(c.slice(1).map((q, i) => q - c[i])) };
    };
    const X = axis(st.map((s) => s.x), W * 0.2), Y = axis(st.map((s) => s.y), H * 0.2);
    if (X.step >= W || Y.step >= H) return null;
    const cells = st.map((_, i) => ({ r: Y.idx[i], c: X.idx[i] }));
    if (new Set(cells.map((p) => `${p.r},${p.c}`)).size !== this.n) return null;
    const rows = Y.c.length, cols = X.c.length;
    const order = ORDERS.find((o) => cells.every((p, i) => { const q = cellOf(i, rows, cols, o); return q.r === p.r && q.c === p.c; })) || null;
    return { rows, cols, order, cells, steps: [{ x: X.step, y: 0 }, { x: 0, y: Y.step }] };
  }

  align(cells, steps, onProgress = () => {}) {
    const D = this.div, { width: W, height: H } = this.tiles[0];
    const def = [{ x: W * 0.9, y: 0 }, { x: 0, y: H * 0.9 }];
    const st = [0, 1].map((k) => (steps && steps[k]) || def[k]);
    const pairs = neighbours(cells), fm = D * this.dm;
    const r = Math.max(4, Math.ceil((0.035 * Math.max(W, H)) / fm));
    const one = (p, c) => {
      const a = search(this.mid[p.a], this.mid[p.b], Math.round(c.x / fm), Math.round(c.y / fm), r, this.minStd, 1);
      const f = search(this.fine[p.a], this.fine[p.b], Math.round(a.x * this.dm), Math.round(a.y * this.dm), Math.max(2, this.dm), this.minStd, 3);
      return Object.assign(p, { x: f.x * D, y: f.y * D, ncc: Math.max(0, f.v), ok: !a.edge && !f.edge && f.v > 0.45 });
    };
    pairs.forEach((p, i) => { one(p, st[p.axis]); if (i % 8 === 0) onProgress(i / pairs.length); });

    // 1画素も合わない組は、同じ向きの組の中央値で代用する
    const typical = [0, 1].map((k) => {
      const g = pairs.filter((p) => p.axis === k && p.ok);
      return g.length ? { x: median(g.map((p) => p.x)), y: median(g.map((p) => p.y)) } : st[k];
    });
    const lim = 0.03 * Math.max(W, H);
    for (const p of pairs) {
      const t = typical[p.axis];
      if (p.ok && Math.hypot(p.x - t.x, p.y - t.y) > lim) p.ok = false;
      if (!p.ok) { p.x = t.x; p.y = t.y; }
      p.w = p.ok ? p.ncc * p.ncc : 0.002;
    }
    const base = cells.map((c) => ({ x: c.c * typical[0].x + c.r * typical[1].x, y: c.c * typical[0].y + c.r * typical[1].y }));
    let pos = base;
    for (let it = 0; it < 8; it++) {
      pos = solve(base, pairs, pos);
      for (const p of pairs) {
        p.res = Math.hypot(pos[p.b].x - pos[p.a].x - p.x, pos[p.b].y - pos[p.a].y - p.y);
        if (p.ok) p.w = (p.ncc * p.ncc) / (1 + (p.res / 2) ** 2);
      }
    }
    const mx = Math.min(...pos.map((p) => p.x)), my = Math.min(...pos.map((p) => p.y));
    return { pos: pos.map((p) => ({ x: Math.round(p.x - mx), y: Math.round(p.y - my) })), pairs: pairs.map(({ a, b, axis, ncc: v, ok, res }) => ({ a, b, axis, ncc: v, ok, res })), steps: typical };
  }
}

// 重み付き最小二乗（共役勾配法）。base への弱い拘束で孤立した画像も決まる
function solve(base, pairs, init) {
  const n = base.length, eps = 1e-6, out = init.map((p) => ({ ...p }));
  for (const k of ['x', 'y']) {
    const mul = (v) => {
      const r = v.map((q) => q * eps);
      for (const p of pairs) { const d = p.w * (v[p.b] - v[p.a]); r[p.b] += d; r[p.a] -= d; }
      return r;
    };
    const b = base.map((p) => p[k] * eps);
    for (const p of pairs) { b[p.b] += p.w * p[k]; b[p.a] -= p.w * p[k]; }
    let x = init.map((p) => p[k]);
    const Ax = mul(x);
    let r = b.map((v, i) => v - Ax[i]), d = [...r], rr = r.reduce((s, v) => s + v * v, 0);
    for (let it = 0; it < 20 * n && rr > 1e-10; it++) {
      const q = mul(d), al = rr / d.reduce((s, v, i) => s + v * q[i], 0);
      for (let i = 0; i < n; i++) { x[i] += al * d[i]; r[i] -= al * q[i]; }
      const r2 = r.reduce((s, v) => s + v * v, 0), be = r2 / rr;
      rr = r2;
      for (let i = 0; i < n; i++) d[i] = r[i] + be * d[i];
    }
    x.forEach((v, i) => { out[i][k] = v; });
  }
  return out;
}

/** 原画像から、位置合わせ用の縮小した明るさ画像を作る */
export function toGray(img, div) {
  const { width: w, height: h, channels: ch, data, bits } = img;
  const W = Math.floor(w / div), H = Math.floor(h / div), out = new Uint16Array(W * H), f = (bits === 8 ? 256 : 1) / (div * div * (ch === 3 ? 4 : 1));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (let j = 0; j < div; j++) {
      let p = ((y * div + j) * w + x * div) * ch;
      for (let i = 0; i < div; i++, p += ch) s += ch === 3 ? data[p] + 2 * data[p + 1] + data[p + 2] : data[p];
    }
    out[y * W + x] = s * f;
  }
  return { gw: W, gh: H, gray: out };
}
