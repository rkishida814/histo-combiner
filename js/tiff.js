// TIFF の読み取り（先頭ページのみ）。画素値は一切変換せずに取り出す。
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };

function readIFD(buf) {
  const dv = new DataView(buf);
  const bom = dv.getUint16(0);
  if (bom !== 0x4949 && bom !== 0x4d4d) throw new Error('TIFF ではありません');
  const le = bom === 0x4949;
  const u16 = (o) => dv.getUint16(o, le);
  const u32 = (o) => dv.getUint32(o, le);
  const u64 = (o) => Number(dv.getBigUint64(o, le));
  const big = u16(2) === 43;
  let p = big ? u64(8) : u32(4);
  const n = big ? u64(p) : u16(p);
  p += big ? 8 : 2;
  const tags = new Map();
  const esz = big ? 20 : 12;
  for (let i = 0; i < n; i++, p += esz) {
    const tag = u16(p), type = u16(p + 2);
    const count = big ? u64(p + 4) : u32(p + 4);
    const field = p + (big ? 12 : 8);
    const size = (TYPE_SIZE[type] || 1) * count;
    const off = size <= (big ? 8 : 4) ? field : (big ? u64(field) : u32(field));
    tags.set(tag, { type, count, off, size });
  }
  const num = (e, i) => {
    const o = e.off + i * TYPE_SIZE[e.type];
    switch (e.type) {
      case 1: case 7: return dv.getUint8(o);
      case 3: return u16(o);
      case 4: case 13: return u32(o);
      case 5: return u32(o) / u32(o + 4);
      case 16: case 18: return u64(o);
      case 11: return dv.getFloat32(o, le);
      case 12: return dv.getFloat64(o, le);
      default: return NaN;
    }
  };
  return {
    le, buf, tags,
    get: (t, d) => (tags.has(t) ? num(tags.get(t), 0) : d),
    all: (t) => { const e = tags.get(t); return e ? Array.from({ length: e.count }, (_, i) => num(e, i)) : null; },
    str: (t) => {
      const e = tags.get(t);
      return e ? new TextDecoder().decode(new Uint8Array(buf, e.off, e.size)).replace(/\0+$/, '') : '';
    },
  };
}

// 辞書の各語を「出力済みの位置と長さ」で持つ LZW 展開
function lzw(src, dst) {
  if (src.length > 1 && src[0] === 0 && (src[1] & 1)) throw new Error('旧形式の LZW 圧縮 TIFF には対応していません');
  const offs = new Uint32Array(4097), lens = new Uint32Array(4097);
  let next = 258, bits = 9, acc = 0, nb = 0, sp = 0, dp = 0, prevOff = -1, prevLen = 0;
  const end = dst.length;
  while (dp < end) {
    while (nb < bits) {
      if (sp >= src.length) return;
      acc = ((acc << 8) | src[sp++]) & 0xffffff;
      nb += 8;
    }
    const code = (acc >>> (nb - bits)) & ((1 << bits) - 1);
    nb -= bits;
    if (code === 257) return;
    if (code === 256) { next = 258; bits = 9; prevOff = -1; continue; }
    const start = dp;
    if (code < 256) dst[dp++] = code;
    else {
      let o, l;
      if (code < next) { o = offs[code]; l = lens[code]; }
      else if (code === next && prevOff >= 0) { o = prevOff; l = prevLen + 1; }
      else throw new Error('LZW データが壊れています');
      if (dp + l > end) l = end - dp;
      for (let i = 0; i < l; i++) dst[dp++] = dst[o + i];
    }
    if (prevOff >= 0 && next < 4096) { offs[next] = prevOff; lens[next] = prevLen + 1; next++; }
    prevOff = start; prevLen = dp - start;
    // 次に登録される語の番号を先取りして桁を上げる（TIFF の early change）
    if (next >= 2047) bits = 12; else if (next >= 1023) bits = 11; else if (next >= 511) bits = 10; else bits = 9;
  }
}

function packbits(src, dst) {
  let s = 0, d = 0;
  while (s < src.length && d < dst.length) {
    const n = (src[s++] << 24) >> 24;
    if (n >= 0) { for (let i = 0; i <= n && d < dst.length; i++) dst[d++] = src[s++]; }
    else if (n !== -128) { const v = src[s++]; for (let i = 0; i < 1 - n && d < dst.length; i++) dst[d++] = v; }
  }
}

async function inflate(src, dst) {
  const rd = new Blob([src]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let d = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    dst.set(value.subarray(0, dst.length - d), d);
    d = Math.min(dst.length, d + value.length);
  }
}

const HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** @returns {Promise<{width,height,channels,bits,data}>} channels は 1 か 3、bits は 8 か 16 */
export async function decodeTiff(buf) {
  const t = readIFD(buf);
  const width = t.get(256), height = t.get(257);
  const bits = t.get(258, 1), comp = t.get(259, 1), photo = t.get(262, 1);
  const spp = t.get(277, 1), planar = t.get(284, 1), pred = t.get(317, 1);
  if (bits !== 8 && bits !== 16) throw new Error(`${bits} bit の TIFF には対応していません（8 / 16 bit のみ）`);
  if (t.get(339, 1) !== 1) throw new Error('符号付き・浮動小数点の TIFF には対応していません');
  if (![1, 5, 8, 32946, 32773].includes(comp)) throw new Error(`この TIFF の圧縮方式（番号 ${comp}）には対応していません`);
  if (![0, 1, 2, 3].includes(photo)) throw new Error(`この TIFF の色形式（番号 ${photo}）には対応していません`);
  if (pred !== 1 && pred !== 2) throw new Error('この TIFF の予測方式には対応していません');

  const tiled = t.tags.has(322);
  const bw = tiled ? t.get(322) : width;
  const bh = tiled ? t.get(323) : Math.min(height, t.get(278, height));
  const offs = t.all(tiled ? 324 : 273), cnts = t.all(tiled ? 325 : 279);
  if (!offs) throw new Error('TIFF の画素データが見つかりません');
  const across = Math.ceil(width / bw), down = Math.ceil(height / bh);
  const planes = planar === 2 ? spp : 1, cspp = planar === 2 ? 1 : spp;
  const channels = photo === 3 || spp >= 3 ? 3 : 1;
  const srcCh = photo === 3 ? 1 : channels;
  const bps = bits / 8;
  const Arr = bits === 16 ? Uint16Array : Uint8Array;
  const data = new Arr(width * height * srcCh);

  for (let pl = 0; pl < planes; pl++) {
    if (planar === 2 && pl >= srcCh) break;
    for (let by = 0; by < down; by++) for (let bx = 0; bx < across; bx++) {
      const k = pl * across * down + by * across + bx;
      const rows = tiled ? bh : Math.min(bh, height - by * bh);
      const rowN = bw * cspp;
      const out = new Uint8Array(rowN * rows * bps);
      const need = cnts ? cnts[k] : out.length;
      if (offs[k] + need > buf.byteLength) throw new Error('TIFF ファイルが途中で切れています');
      const src = new Uint8Array(buf, offs[k], need);
      if (comp === 1) out.set(src.subarray(0, out.length));
      else if (comp === 5) lzw(src, out);
      else if (comp === 32773) packbits(src, out);
      else await inflate(src, out);
      if (bps === 2 && t.le !== HOST_LE) for (let i = 0; i < out.length; i += 2) { const v = out[i]; out[i] = out[i + 1]; out[i + 1] = v; }
      const px = bps === 2 ? new Uint16Array(out.buffer) : out;
      if (pred === 2) for (let y = 0; y < rows; y++) for (let i = y * rowN + cspp, e = (y + 1) * rowN; i < e; i++) px[i] += px[i - cspp];
      const w = Math.min(bw, width - bx * bw), h = Math.min(rows, height - by * bh);
      for (let y = 0; y < h; y++) {
        let d = ((by * bh + y) * width + bx * bw) * srcCh;
        let s = y * rowN;
        if (planar === 2) for (let x = 0; x < w; x++, d += srcCh) data[d + pl] = px[s++];
        else if (cspp === srcCh) data.set(px.subarray(s, s + w * srcCh), d);
        else for (let x = 0; x < w; x++, s += cspp, d += srcCh) for (let c = 0; c < srcCh; c++) data[d + c] = px[s + c];
      }
    }
  }
  if (photo === 0) { const m = bits === 16 ? 65535 : 255; for (let i = 0; i < data.length; i++) data[i] = m - data[i]; }
  if (photo === 3) {
    const map = t.all(320), n = map.length / 3, rgb = new Uint8Array(width * height * 3);
    for (let i = 0, d = 0; i < data.length; i++) for (let c = 0; c < 3; c++) rgb[d++] = map[c * n + data[i]] >> 8;
    return { width, height, channels: 3, bits: 8, data: rgb };
  }
  return { width, height, channels, bits, data };
}

/** 縮尺（µm/px）とステージ座標（px 換算）を、残っていれば取り出す */
export function readTiffMeta(buf) {
  const r = { umpp: null, umppSource: '', stage: null };
  let t;
  try { t = readIFD(buf); } catch { return r; }
  try { keyence(t, r); } catch { /* 記録が壊れていても画像は使える */ }
  if (r.umpp) return r;
  const desc = t.str(270);
  const ome = /PhysicalSizeX="([\d.eE+-]+)"/.exec(desc);
  if (ome) {
    const unit = (/PhysicalSizeXUnit="([^"]+)"/.exec(desc) || [])[1] || 'µm';
    const f = { nm: 1e-3, mm: 1e3, cm: 1e4 }[unit] || 1;
    r.umpp = Number(ome[1]) * f; r.umppSource = 'OME-TIFF の記録';
    return r;
  }
  const xr = t.get(282, 0);
  if (xr > 0) {
    if (/ImageJ=/.test(desc) && /unit=(micron|um|µm|\\u00B5m)/.test(desc)) { r.umpp = 1 / xr; r.umppSource = 'ImageJ の記録'; return r; }
    // cm 指定は顕微鏡の較正に使われる。inch 指定（72/96/300dpi 等）は印刷用なので使わない
    if (t.get(296, 2) === 3 && 1e4 / xr < 50) { r.umpp = 1e4 / xr; r.umppSource = 'TIFF の解像度の記録'; }
  }
  return r;
}

// キーエンス BZ シリーズ：EXIF の MakerNote に較正値と XML がある
function keyence(t, r) {
  const exif = t.get(34665, 0);
  if (!exif) return;
  const { buf, le } = t, dv = new DataView(buf);
  const n = dv.getUint16(exif, le);
  let mk = 0;
  for (let i = 0; i < n; i++) { const p = exif + 2 + i * 12; if (dv.getUint16(p, le) === 37500) mk = dv.getUint32(p + 8, le); }
  if (!mk || new TextDecoder('latin1').decode(new Uint8Array(buf, mk, 7)) !== 'KmsFile') return;
  const m = dv.getUint16(mk + 8, true);
  let xml = '';
  for (let i = 0; i < m; i++) {
    const p = mk + 10 + i * 12, tag = dv.getUint16(p, true), cnt = dv.getUint32(p + 4, true), off = dv.getUint32(p + 8, true);
    if (tag === 0x11 && cnt === 14) {
      const v = dv.getFloat64(off + 6, true);
      if (v > 1e-4 && v < 1e4) { r.umpp = v; r.umppSource = 'キーエンス BZ の較正値'; }
    } else if (tag === 0x800) xml = new TextDecoder().decode(new Uint8Array(buf, off, cnt));
  }
  const num = (name) => { const g = new RegExp(`<${name}[^>]*>(-?\\d+)<`).exec(xml); return g ? Number(g[1]) : null; };
  const x = num('StageLocationX'), y = num('StageLocationY');
  // 座標は nm。ステージの +X / +Y は画像の左 / 上に当たる
  if (r.umpp && x !== null && y !== null && (x || y)) r.stage = { x: -x / 1000 / r.umpp, y: -y / 1000 / r.umpp };
}
