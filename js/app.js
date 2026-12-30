import { cellOf } from './register.js?v=712542b2';
import { installRestPop } from './rest-pop.js?v=712542b2';

const $ = (id) => document.getElementById(id);
const FULL_CACHE = 16; // 原寸のまま持っておく画像の枚数（表示用）
const FONT = 'Arial, Helvetica, sans-serif';

// ---- ワーカー ----
class Remote {
  constructor() {
    this.w = new Worker(new URL('./worker.js?v=712542b2', import.meta.url), { type: 'module' });
    this.calls = new Map();
    this.id = 0;
    this.w.onmessage = async ({ data: m }) => {
      const c = this.calls.get(m.id);
      if (!c) return;
      if (m.chunk) {
        try { await c.onChunk(m.chunk); this.w.postMessage({ ack: m.ack }); }
        catch (e) { this.w.postMessage({ ack: m.ack, error: e.message || '書き込みに失敗しました' }); }
      } else if (m.progress !== undefined) c.onProgress?.(m.progress);
      else {
        this.calls.delete(m.id);
        if (m.error) c.ng(new Error(m.error)); else c.ok(m.result);
      }
    };
    this.w.onerror = (e) => this.fail(e.message || '計算処理が停止しました');
  }
  call(type, args = {}, { transfer = [], onProgress, onChunk } = {}) {
    return new Promise((ok, ng) => {
      const id = ++this.id;
      this.calls.set(id, { ok, ng, onProgress, onChunk });
      this.w.postMessage({ ...args, type, id }, transfer);
    });
  }
  fail(msg) { for (const c of this.calls.values()) c.ng(new Error(msg)); this.calls.clear(); }
  stop() { this.w.terminate(); this.fail('中止しました'); }
}
const pool = Array.from({ length: Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1)) }, () => new Remote());
const aligner = new Remote();

// ---- 状態 ----
let groups = [], S = null, token = 0, sel = -1, barPos = null, saving = false;
let lastCrop = null; // 前回のトリミング範囲の大きさ { w, h }（画素）。ページを開いているあいだだけ覚える
const touched = new Set(); // 利用者が自分で決めたバーの寸法。残りは保存する範囲に合わせて決める
const view = { s: 1, x: 0, y: 0 };

function busy(text, p) {
  $('busy').hidden = !text;
  if (!text) return;
  $('busyText').textContent = text;
  if (p === undefined) $('busyBar').removeAttribute('value'); else $('busyBar').value = p;
}
function warn(list) {
  $('warn').replaceChildren(...list.map((t) => Object.assign(document.createElement('li'), { textContent: t })));
}
const fmt = (n) => Math.round(n).toLocaleString('ja-JP');

// ---- フォルダ読み込み ----
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
const stage = $('stage');
$('pick').onclick = () => $('dir').click();
$('dir').onchange = (e) => {
  openFiles([...e.target.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
  e.target.value = '';
};
stage.ondragover = (e) => { e.preventDefault(); stage.classList.add('drop'); };
stage.ondragleave = () => stage.classList.remove('drop');
stage.ondrop = async (e) => {
  e.preventDefault();
  stage.classList.remove('drop');
  const out = [];
  const walk = async (en) => {
    if (en.isFile) { out.push({ file: await new Promise((ok, ng) => en.file(ok, ng)), path: en.fullPath.slice(1) }); return; }
    const rd = en.createReader();
    for (;;) {
      const b = await new Promise((ok, ng) => rd.readEntries(ok, ng));
      if (!b.length) break;
      for (const x of b) await walk(x);
    }
  };
  const roots = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  try { for (const r of roots) await walk(r); openFiles(out); }
  catch (err) { warn([`フォルダを読めませんでした：${err.message}`]); }
};

// フォルダと名前の型が同じものを1組にする。蛍光の CH1 / CH2 などは別の組に分ける
function openFiles(list) {
  if (saving) return;
  const map = new Map(), dirs = new Map();
  for (const f of list) {
    const name = f.path.split('/').pop(), dir = f.path.slice(0, -name.length - 1);
    if (name.startsWith('.') || !/\.(tiff?|png|jpe?g|bmp|webp)$/i.test(name)) continue;
    const kind = name.replace(/(ch|channel)?(\d+)/gi, (m, c) => (c ? m : '#'));
    const key = `${dir}/${kind}`;
    if (!map.has(key)) map.set(key, { dir, kind, files: [] });
    map.get(key).files.push(f);
    if (!dirs.has(dir)) dirs.set(dir, { dir, kind: 'すべての画像', files: [], kinds: new Set() });
    dirs.get(dir).files.push(f);
    dirs.get(dir).kinds.add(kind);
  }
  groups = [...map.values()].sort((a, b) => b.files.length - a.files.length);
  for (const d of dirs.values()) if (d.kinds.size > 1) groups.push(d);
  groups = groups.filter((g) => g.files.length > 1);
  if (!groups.length) { warn(['つなげられる画像（2枚以上）が見つかりませんでした。連番の画像が入ったフォルダを選んでください。']); return; }
  for (const g of groups) g.files.sort((a, b) => collator.compare(a.path, b.path));
  $('groupRow').hidden = groups.length < 2;
  $('group').replaceChildren(...groups.map((g, i) => new Option(`${g.dir.split('/').pop() || ''}/${g.kind}（${g.files.length}枚）`, i)));
  loadGroup(groups[0]);
}
$('group').onchange = (e) => loadGroup(groups[e.target.value]);

const sigOf = (t) => `${t.width}×${t.height}・${t.channels === 3 ? 'カラー' : '白黒'}${t.bits}bit`;

async function loadGroup(g) {
  const my = ++token, n = g.files.length, res = Array(n).fill(null), bad = [];
  if (S) forgetCrop();
  S = null; sel = -1; barPos = null; touched.clear();
  $('work').disabled = true; $('empty').hidden = true; $('zoom').hidden = true; $('info').textContent = '';
  hideRest(); warn([]); draw();
  let next = 0, done = 0;
  busy(`画像を読み込み中 0 / ${n}`, 0);
  await Promise.all(pool.map(async (w) => {
    while (next < n && my === token) {
      const i = next++;
      try { res[i] = await w.call('load', { file: g.files[i].file }); } catch (e) { bad.push([g.files[i].file.name, e.message]); }
      done++;
      if (my === token) busy(`画像を読み込み中 ${done} / ${n}`, done / n);
    }
  }));
  if (my !== token) return;

  // 大きさ・形式が多数派と違うもの（連結済みの画像など）は外す
  const count = new Map();
  for (const t of res) if (t) count.set(sigOf(t), (count.get(sigOf(t)) || 0) + 1);
  const major = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const msgs = [], tiles = [], odd = [];
  if (bad.length) msgs.push(`${bad.length}枚を読めませんでした（${bad[0][0]}：${bad[0][1]}）。抜けた分だけ並びがずれることがあります。`);
  res.forEach((t, i) => {
    if (!t) return;
    const { file } = g.files[i];
    if (sigOf(t) === major) tiles.push({ ...t, file, name: file.name }); else odd.push(file.name);
  });
  if (odd.length) msgs.push(`大きさや形式が違う${odd.length}枚を除きました（${odd.slice(0, 3).join('、')}${odd.length > 3 ? ' など' : ''}）。`);
  if (tiles.length < 2) {
    busy(''); $('empty').hidden = false;
    warn([...msgs, 'つなげられる画像が2枚以上ありませんでした。']);
    return;
  }
  warn(msgs);

  const t0 = tiles[0];
  const win = t0.bits === 8 ? [0, 255] : [Math.min(...tiles.map((t) => t.min)), Math.max(...tiles.map((t) => t.max))];
  busy('並び方を調べています');
  try {
    await Promise.all(tiles.map(async (t, i) => {
      t.bmp = await pool[i % pool.length].call('bitmap', { w: t.small.w, h: t.small.h, channels: t.channels, data: t.small.data, win }, { transfer: [t.small.data.buffer] });
      t.small = null;
    }));
    const forAlign = tiles.map(({ width, height, gw, gh, gray, stage: st }) => ({ width, height, gw, gh, gray, stage: st }));
    const stagePos = await aligner.call('init', { div: t0.div, tiles: forAlign }, { transfer: tiles.map((t) => t.gray.buffer) });
    if (my !== token) return;
    for (const t of tiles) t.gray = null;
    const white = t0.bits === 8 ? 255 : win[1] < 4096 ? 4095 : 65535;
    S = { tiles, W: t0.width, H: t0.height, ch: t0.channels, bits: t0.bits, win, white, name: g.dir.split('/').pop() || 'image', stagePos, cands: [], pos: null, manual: [], pairs: [], full: new Map(), bpp: new Map(), umpp: t0.umpp };
    $('nudge').checked = false; $('nudgeHelp').hidden = true;
    $('info').textContent = `${tiles.length}枚、1枚 ${sigOf(t0)}（${t0.name} 〜 ${tiles[tiles.length - 1].name}）`;
    $('umpp').value = t0.umpp ? Number(t0.umpp.toPrecision(6)) : '';
    $('umppSrc').textContent = t0.umpp ? `${t0.umppSource}から読み取りました。` : '縮尺の記録がありません。数値を入れるとスケールバーを付けられます。';
    $('len').value = '';
    $('place').value = 'out-r';
    $('bg').value = t0.bits === 16 ? 'black' : 'white';
    $('color').value = t0.bits === 16 ? 'white' : 'black';
    if (stagePos) {
      S.cands = [{ ...stagePos, stage: true }];
      await applyLayout(S.cands[0], my, true);
    } else await guess(my);
  } catch (e) {
    if (my === token) { busy(''); warn([...msgs, `処理できませんでした：${e.message}`]); }
  }
}

// ---- 並び方 ----
const orderText = (o) => (o ? `${o.right ? '右' : '左'}${o.bottom ? '下' : '上'}から${o.byCol ? '縦' : '横'}・${o.snake ? '折り返し' : '戻る'}` : '記録どおり');

async function guess(my = token) {
  const st = S;
  const list = await aligner.call('guess', {}, { onProgress: (p) => my === token && busy('折り返しの位置を推定中', p) });
  if (my !== token) return;
  if (!list.length) throw new Error('並び方の候補を作れませんでした');
  st.cands = [...(st.stagePos ? [{ ...st.stagePos, stage: true }] : []), ...list];
  if (st.pos) showCands(); else await applyLayout(st.cands[0], my, true);
}

async function run(f) {
  const my = token;
  $('work').disabled = true;
  try { await f(my); } catch (e) { if (my === token) warn([`処理できませんでした：${e.message}`]); }
  if (my === token) { busy(''); $('work').disabled = !S?.pos; }
}
$('guess').onclick = () => run(guess);

function foundText(L) {
  if (L.stage) return '撮影位置の記録が画像に残っていたので、それに従って並べました。';
  if (L.manual) return '指定された並び方で合わせました。';
  return L.score >= 0.6 ? '画像の模様から推定しました。' : '画像の模様から推定しましたが、確実ではありません。下の候補と見比べてください。';
}
function fitText(pairs) {
  const all = pairs.length, ok = pairs.filter((p) => p.ok).length;
  const head = `隣り合う${all}か所のうち${ok}か所で模様が一致しました。`;
  if (ok === all) return head;
  return head + (ok < all * 0.6 ? '並び方が違う可能性があります。' : '残りは模様が少ないため、周りの間隔から位置を決めています（「番号と境目を表示」で橙色の線）。');
}

async function applyLayout(L, my = token, first = false) {
  const st = S;
  const cells = L.cells || st.tiles.map((_, i) => cellOf(i, L.rows, L.cols, L.order));
  busy('位置を合わせています', 0);
  const r = await aligner.call('align', { cells, steps: L.steps || null }, { onProgress: (p) => my === token && busy('位置を合わせています', p) });
  if (my !== token) return;
  if (r.score !== null) L.score = r.score;
  Object.assign(st, { layout: L, cells, pos: r.pos, pairs: r.pairs, manual: st.tiles.map(() => ({ x: 0, y: 0 })), fresh: true });
  sel = -1; $('undo').hidden = true;
  forgetCrop();
  $('rows').value = L.rows; $('cols').value = L.cols;
  if (L.order) {
    $('corner').value = (L.order.bottom ? 'b' : 't') + (L.order.right ? 'r' : 'l');
    $('dirn').value = L.order.byCol ? 'col' : 'row';
    $('snake').value = L.order.snake ? '1' : '0';
  }
  $('found').textContent = foundText(L);
  $('fit').textContent = fitText(r.pairs);
  refresh();
  if (first) { defaultBar(); refresh(); }
  busy(''); $('zoom').hidden = false; $('work').disabled = false;
  fitView(); showCands();
}

function showCands() {
  $('cands').replaceChildren(...S.cands.map((c) => {
    const b = document.createElement('button'), li = document.createElement('li'), pct = document.createElement('span');
    pct.textContent = c.stage ? '記録' : `一致 ${Math.round(Math.max(0, c.score) * 100)}%`;
    b.append(`${c.rows}行×${c.cols}列　${orderText(c.order)}`, pct);
    const same = (a, d) => a === d || (a.order && d.order && !a.stage && !d.stage && a.rows === d.rows && a.cols === d.cols && Object.keys(a.order).every((k) => a.order[k] === d.order[k]));
    b.setAttribute('aria-pressed', !!same(c, S.layout));
    b.onclick = () => run((my) => applyLayout(c, my));
    li.append(b);
    return li;
  }));
}

function manualLayout(rows, cols) {
  const c = $('corner').value;
  const order = { byCol: $('dirn').value === 'col', snake: $('snake').value === '1', right: c[1] === 'r', bottom: c[0] === 'b' };
  run((my) => applyLayout({ rows, cols, manual: true, order }, my));
}
const intOf = (id) => Math.max(1, Math.min(S.tiles.length, Math.round(Number($(id).value)) || 1));
// 片方を直すと、枚数に合わせてもう片方も決まる
$('rows').onchange = () => { const r = intOf('rows'); manualLayout(r, Math.ceil(S.tiles.length / r)); };
$('cols').onchange = () => { const c = intOf('cols'); manualLayout(Math.ceil(S.tiles.length / c), c); };
$('swap').onclick = () => manualLayout(intOf('cols'), intOf('rows'));
for (const id of ['corner', 'dirn', 'snake']) $(id).onchange = () => manualLayout(intOf('rows'), intOf('cols'));

// ---- 位置とスケールバー ----
function refresh() {
  if (!S?.pos) return;
  const { W, H } = S, p = S.pos.map((q, i) => ({ x: q.x + S.manual[i].x, y: q.y + S.manual[i].y }));
  const x0 = Math.min(...p.map((q) => q.x)), y0 = Math.min(...p.map((q) => q.y));
  S.p = p;
  S.box = { x: x0, y: y0, w: Math.max(...p.map((q) => q.x)) + W - x0, h: Math.max(...p.map((q) => q.y)) + H - y0 };
  // 各画像の受け持ち範囲（隣との中間線まで）
  const at = new Map(S.cells.map((c, i) => [`${c.r},${c.c}`, i]));
  S.own = S.cells.map(({ r, c }, i) => {
    const q = p[i], near = (dr, dc) => p[at.get(`${r + dr},${c + dc}`)];
    const l = near(0, -1), rt = near(0, 1), u = near(-1, 0), d = near(1, 0);
    const a = l ? Math.max(q.x, (l.x + W + q.x) / 2) : q.x, b = rt ? Math.min(q.x + W, (q.x + W + rt.x) / 2) : q.x + W;
    const t = u ? Math.max(q.y, (u.y + H + q.y) / 2) : q.y, e = d ? Math.min(q.y + H, (q.y + H + d.y) / 2) : q.y + H;
    return { x: a, y: t, w: Math.max(0, b - a), h: Math.max(0, e - t) };
  });
  if (S.crop) S.crop = overlap(S.crop, S.box);
  S.base = cropped() || S.box; // 保存する画像の範囲。バーはこの範囲を基準に置く
  layoutBar(); showCrop(); draw();
}

// ---- トリミング ----
function overlap(a, b) {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}
const cropped = () => ($('cropOn').checked && S.crop) || null;

function showCrop() {
  const c = S.crop, on = $('cropOn').checked, um = (n) => fmt(n * S.umpp);
  $('cropBox').hidden = !on;
  $('cropNew').hidden = !c;
  $('cropLast').hidden = !!c || !lastCrop;
  $('cropW').value = c ? c.w : ''; $('cropH').value = c ? c.h : '';
  $('cropHelp').textContent = c
    ? `${S.umpp ? `実寸 ${um(c.w)} × ${um(c.h)} µm。` : ''}枠の辺や角をドラッグすると大きさが、内側をドラッグすると位置が変わります。画面の移動はスクロールか、枠の外のドラッグです。`
    : '画像の上をドラッグして、残す範囲を囲んでください。選ぶまでは全体が保存されます。';
  $('save').textContent = on && c ? '切り取った範囲を保存' : '連結画像を保存';
}

// 範囲が決まったら、バーの寸法を範囲に合わせ直す
function commitCrop() {
  refresh();
  const c = cropped();
  if (c && $('place').value === 'free' && S.bar && !overlap(S.bar, c)) { $('place').value = 'out-r'; barPos = null; }
  defaultBar(); refresh();
}

function dragCrop(d, q) {
  const B = S.box, dx = q.x - d.q0.x, dy = q.y - d.q0.y, c = d.c;
  if (d.hit === 'move') {
    const x = Math.round(Math.max(B.x, Math.min(B.x + B.w - c.w, c.x + dx))), y = Math.round(Math.max(B.y, Math.min(B.y + B.h - c.h, c.y + dy)));
    S.crop = { ...c, x, y };
  } else {
    const xs = d.hit === 'new' ? [d.q0.x, q.x] : [c.x + (d.hit.includes('w') ? dx : 0), c.x + c.w + (d.hit.includes('e') ? dx : 0)];
    const ys = d.hit === 'new' ? [d.q0.y, q.y] : [c.y + (d.hit.includes('n') ? dy : 0), c.y + c.h + (d.hit.includes('s') ? dy : 0)];
    const x = Math.round(Math.min(...xs)), y = Math.round(Math.min(...ys));
    S.crop = overlap({ x, y, w: Math.round(Math.max(...xs)) - x, h: Math.round(Math.max(...ys)) - y }, B) || (d.hit === 'new' ? null : S.crop);
  }
  refresh();
}

// トリミングモードをやめ、範囲の大きさだけを覚えておく
function forgetCrop() {
  if (S.crop) lastCrop = { w: S.crop.w, h: S.crop.h };
  S.crop = null;
  $('cropOn').checked = false;
}
function startCrop() {
  forgetCrop();
  $('cropOn').checked = true;
  commitCrop();
  cv.style.cursor = CROSS;
}
function endCrop() {
  forgetCrop();
  commitCrop();
  cv.style.cursor = 'grab';
}
// 前回と同じ大きさの範囲を、いま画面に出ている所の中心に置く（画像からはみ出す分は内側へ寄せる）
function restoreCrop() {
  const B = S.box, w = Math.min(lastCrop.w, B.w), h = Math.min(lastCrop.h, B.h), m = toImage({ x: stage.clientWidth / 2, y: stage.clientHeight / 2 });
  const at = (c, size, lo, all) => Math.max(lo, Math.min(lo + all - size, Math.round(c - size / 2)));
  S.crop = { x: at(m.x, w, B.x, B.w), y: at(m.y, h, B.y, B.h), w, h };
  $('cropOn').checked = true;
  commitCrop();
}

$('cropOn').onchange = () => ($('cropOn').checked ? startCrop() : endCrop());
$('cropNew').onclick = startCrop;
$('cropLast').onclick = restoreCrop;
for (const id of ['cropW', 'cropH']) $(id).onchange = () => {
  const B = S.box, c = S.crop || B, v = Math.round(num(id));
  if (v < 1) { showCrop(); return; }
  const w = id === 'cropW' ? Math.min(v, B.w) : c.w, h = id === 'cropH' ? Math.min(v, B.h) : c.h;
  // 中心を保って大きさだけ変える
  const at = (p, len, size, lo, all) => Math.max(lo, Math.min(lo + all - size, Math.round(p + (len - size) / 2)));
  S.crop = { x: at(c.x, c.w, w, B.x, B.w), y: at(c.y, c.h, h, B.y, B.h), w, h };
  commitCrop();
};

function defaultLength() {
  const t = S.base.w * S.umpp * 0.12, e = 10 ** Math.floor(Math.log10(t));
  const len = [1, 2, 5, 10].map((k) => k * e).reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a));
  $('len').value = Number(len.toPrecision(3));
}
function defaultBar() {
  const m = Math.min(S.base.w, S.base.h);
  if (!touched.has('font')) $('font').value = Math.max(12, Math.round(m * 0.02));
  if (!touched.has('thick')) $('thick').value = Math.max(2, Math.round(m * 0.003));
  if (S.umpp && !touched.has('len')) defaultLength();
}

const measure = document.createElement('canvas').getContext('2d');
const num = (id) => Number($(id).value) || 0;
function readUmpp() {
  const v = num('umpp'), rec = S.tiles[0].umpp;
  // 欄には丸めた値を出しているので、変えられていなければ記録の値をそのまま使う
  return v > 0 ? (rec && Math.abs(v / rec - 1) < 1e-5 ? rec : v) : null;
}

function layoutBar() {
  const B = S.base, len = num('len'), font = num('font'), thick = Math.max(1, Math.round(num('thick')));
  S.umpp = readUmpp();
  S.bar = null;
  S.out = { ...B };
  if ($('barOn').checked && S.umpp && len > 0) {
    const unit = $('unit').value;
    const text = unit === 'none' || !font ? '' : unit === 'mm' ? `${Number((len / 1000).toPrecision(6))} mm` : `${len} µm`;
    measure.font = `${font}px ${FONT}`;
    const px = Math.max(1, Math.round(len / S.umpp)), w = Math.max(px, Math.ceil(measure.measureText(text).width) + 2);
    const th = text ? Math.round(font * 1.25) : 0, h = th + thick, pad = Math.max(8, Math.round(Math.min(B.w, B.h) * 0.015));
    const place = $('place').value;
    let x, y;
    if (place === 'free' && barPos) ({ x, y } = barPos);
    else {
      x = place.endsWith('l') ? B.x + pad : B.x + B.w - pad - w;
      y = place.startsWith('out') ? B.y + B.h + pad : B.y + B.h - pad - h;
    }
    x = Math.round(x); y = Math.round(y);
    S.bar = { x, y, w, h, px, thick, font, text, th, color: $('color').value };
    if (x < B.x || y < B.y || x + w > B.x + B.w || y + h > B.y + B.h) {
      const x0 = Math.min(B.x, x - pad), y0 = Math.min(B.y, y - pad);
      S.out = { x: x0, y: y0, w: Math.max(B.x + B.w, x + w + pad) - x0, h: Math.max(B.y + B.h, y + h + pad) - y0 };
    }
  }
  // 画面に出す全体：トリミング中は、切り取る前の画像も含める
  const x = Math.min(S.box.x, S.out.x), y = Math.min(S.box.y, S.out.y);
  S.all = { x, y, w: Math.max(S.box.x + S.box.w, S.out.x + S.out.w) - x, h: Math.max(S.box.y + S.box.h, S.out.y + S.out.h) - y };
  showSize();
}

// ---- 保存の設定と容量の目安 ----
function saveOptions() {
  const [format, q] = $('format').value.split('-');
  return { format, quality: Number(q) || 0, shrink: Number($('shrink').value) };
}
const volume = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e7 ? `${Math.round(b / 1e6)} MB` : `${Math.max(0.1, b / 1e6).toFixed(1)} MB`);

function showSize() {
  const st = S, o = saveOptions(), w = Math.ceil(st.out.w / o.shrink), h = Math.ceil(st.out.h / o.shrink);
  const c = cropped(), key = $('format').value + o.shrink + (c ? `:${c.x},${c.y},${c.w},${c.h}` : ''), bpp = o.format === 'tiff' ? st.ch * (st.bits / 8) : st.bpp.get(key);
  const vol = bpp == null ? '容量を計算中です。' : bpp === 0 ? '' : `容量は約${volume(bpp * w * h)}。`;
  const notes = [];
  if (o.shrink === 1 && o.format !== 'jpeg') notes.push('元の画像と同じ細かさ・同じ画質で保存します。');
  if (o.shrink > 1) notes.push(`${o.shrink}×${o.shrink}画素を平均して1画素にします。細かい構造は失われます。スケールバーと縮尺の記録も合わせて直します。`);
  if (o.format === 'jpeg') notes.push('JPEGは画質が少し落ち、元には戻せません。');
  if (o.format === 'jpeg' && st.bits === 16) notes.push('明るさは画面表示と同じ範囲の8bitに直すため、輝度の測定には使えません。');
  if (o.format === 'jpeg' && Math.max(w, h) > 65535) notes.push('JPEGの上限（縦横65,535画素）を超えているので、このままでは保存できません。');
  $('size').textContent = `${fmt(w)} × ${fmt(h)} 画素。${vol}${notes.join('')}`;
  if (bpp !== undefined || saving || drag?.kind === 'crop') return;
  // 保存する範囲にかかる画像から5枚までを実際に圧縮して見積もる。結果は設定ごとに覚えておく（null は計算中、0 は見積もれなかった）
  st.bpp.set(key, null);
  const use = st.tiles.map((t, i) => {
    if (!c) return { file: t.file };
    const r = overlap(st.own[i], c), p = st.p[i];
    if (!r) return null;
    const x = Math.floor(r.x - p.x), y = Math.floor(r.y - p.y);
    return { file: t.file, rect: { x, y, w: Math.min(st.W - x, Math.ceil(r.w)), h: Math.min(st.H - y, Math.ceil(r.h)) } };
  }).filter(Boolean);
  const some = [...new Set([0.1, 0.3, 0.5, 0.7, 0.9].map((q) => Math.floor(q * use.length)))].map((i) => use[i]);
  const files = some.map((u) => u.file), rects = c && some.map((u) => u.rect);
  pool[pool.length - 1].call('estimate', { files, rects, ...o, win: st.win }).catch(() => 0).then((v) => { st.bpp.set(key, v); if (S === st) showSize(); });
}

function paintBar(c, b, ox, oy) {
  c.fillStyle = b.color; c.textAlign = 'center'; c.textBaseline = 'alphabetic'; c.font = `${b.font}px ${FONT}`;
  if (b.text) c.fillText(b.text, ox + b.w / 2, oy + b.font * 0.92);
  c.fillRect(ox + Math.round((b.w - b.px) / 2), oy + b.th, b.px, b.thick);
}

$('umpp').onchange = () => {
  S.umpp = readUmpp();
  if (S.umpp && !num('len')) defaultLength();
  $('umppSrc').textContent = !S.umpp ? '数値を入れるとスケールバーを付けられます。' : S.umpp === S.tiles[0].umpp ? `${S.tiles[0].umppSource}から読み取りました。` : '入力した値を使います。';
  refresh();
};
for (const id of ['barOn', 'len', 'font', 'thick', 'unit', 'color', 'place', 'bg']) {
  $(id).addEventListener('input', () => { touched.add(id); $('barBox').hidden = !$('barOn').checked; refresh(); });
}

for (const id of ['format', 'shrink']) $(id).addEventListener('input', showSize);

// ---- 表示 ----
const cv = $('view'), cx = cv.getContext('2d');
let raf = 0;
function draw() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
new ResizeObserver(() => { if (S?.fresh) fitView(); else draw(); }).observe(stage);

const fitScale = () => Math.min((stage.clientWidth - 40) / S.all.w, (stage.clientHeight - 90) / S.all.h);
function fitView() {
  if (!S?.all) return;
  const w = stage.clientWidth, h = stage.clientHeight, o = S.all;
  view.s = fitScale();
  view.x = (w - o.w * view.s) / 2 - o.x * view.s;
  view.y = (h - 40 - o.h * view.s) / 2 - o.y * view.s;
  draw();
}
function zoomAt(f, mx = stage.clientWidth / 2, my = stage.clientHeight / 2) {
  if (!S?.p) return;
  const s = Math.max(0.005, Math.min(16, view.s * f)), k = s / view.s;
  view.x = mx - (mx - view.x) * k; view.y = my - (my - view.y) * k; view.s = s;
  S.fresh = false;
  draw();
}
$('zin').onclick = () => zoomAt(1.5);
$('zout').onclick = () => zoomAt(1 / 1.5);
$('zfit').onclick = () => { if (S) { S.fresh = true; fitView(); } };
$('z100').onclick = () => zoomAt(1 / (devicePixelRatio || 1) / view.s);

// 拡大したときだけ、見えている画像を原寸で読み直す
function fullBitmap(i) {
  const st = S, e = st.full.get(i);
  if (e) { st.full.delete(i); st.full.set(i, e); return e.bmp; }
  if ([...st.full.values()].filter((q) => !q.bmp).length >= pool.length) return null;
  const q = { bmp: null };
  st.full.set(i, q);
  pool[i % pool.length].call('full', { file: st.tiles[i].file, win: st.win }).then((b) => {
    if (S !== st) { b.close(); return; }
    q.bmp = b;
    for (const [k, v] of st.full) {
      if (st.full.size <= FULL_CACHE) break;
      if (v.bmp && k !== i) { if (v.bmp !== st.tiles[k].bmp) v.bmp.close(); st.full.delete(k); }
    }
    draw();
  }).catch(() => { q.bmp = st.tiles[i].bmp; });
  return null;
}

function paint() {
  const dpr = devicePixelRatio || 1, cw = Math.round(stage.clientWidth * dpr), chh = Math.round(stage.clientHeight * dpr);
  if (cv.width !== cw || cv.height !== chh) { cv.width = cw; cv.height = chh; }
  cx.setTransform(1, 0, 0, 1, 0, 0);
  cx.clearRect(0, 0, cw, chh);
  if (!S?.p) return;
  const { W, H } = S, s = view.s * dpr, X = (x) => view.x * dpr + x * s, Y = (y) => view.y * dpr + y * s, crop = cropped(), o = crop ? S.box : S.out;
  $('zval').textContent = `${(s * 100).toFixed(s < 0.1 ? 1 : 0)}%`;
  cx.fillStyle = $('bg').value;
  cx.fillRect(X(o.x), Y(o.y), o.w * s, o.h * s);
  cx.imageSmoothingEnabled = s < 2; cx.imageSmoothingQuality = 'high';
  const vis = [];
  S.own.forEach((c, i) => { if (X(c.x) < cw && X(c.x + c.w) > 0 && Y(c.y) < chh && Y(c.y + c.h) > 0) vis.push(i); });
  const sharp = s * W > S.tiles[0].bmp.width * 1.3 && vis.length <= FULL_CACHE;
  const put = (i, c) => {
    const b = (sharp && fullBitmap(i)) || S.tiles[i].bmp, q = S.p[i];
    const x0 = Math.round(X(c.x)), y0 = Math.round(Y(c.y)), w = Math.round(X(c.x + c.w)) - x0, h = Math.round(Y(c.y + c.h)) - y0;
    const fx = b.width / W / s, fy = b.height / H / s;
    if (w > 0 && h > 0) cx.drawImage(b, (x0 - X(q.x)) * fx, (y0 - Y(q.y)) * fy, w * fx, h * fy, x0, y0, w, h);
  };
  for (const i of vis) put(i, S.own[i]);
  if ($('grid').checked) paintGrid(vis, s, X, Y, dpr);
  if (sel >= 0) {
    const q = S.p[sel], c = { x: q.x, y: q.y, w: W, h: H };
    cx.globalAlpha = 0.6; put(sel, c); cx.globalAlpha = 1;
    cx.lineWidth = 2 * dpr; cx.strokeStyle = '#c81e6a';
    cx.strokeRect(X(q.x), Y(q.y), W * s, H * s);
  }
  const adjusting = drag?.kind === 'crop' && drag.moved;
  if (crop) {
    const ring = (a, b, color) => { // a のうち b の外側だけを塗る
      cx.beginPath(); cx.fillStyle = color;
      for (const r of [a, b]) cx.rect(X(r.x), Y(r.y), r.w * s, r.h * s);
      cx.fill('evenodd');
    };
    ring(S.box, crop, 'rgba(40,46,56,.6)');
    if (!adjusting) ring(S.out, crop, $('bg').value);
  }
  if (S.bar && !adjusting) {
    cx.setTransform(s, 0, 0, s, view.x * dpr, view.y * dpr);
    paintBar(cx, S.bar, S.bar.x, S.bar.y);
    cx.setTransform(1, 0, 0, 1, 0, 0);
  }
  if (crop) {
    const x = X(crop.x), y = Y(crop.y), w = crop.w * s, h = crop.h * s, k = 4 * dpr;
    cx.lineWidth = 3 * dpr; cx.strokeStyle = '#fff'; cx.strokeRect(x, y, w, h);
    cx.lineWidth = 1.5 * dpr; cx.strokeStyle = '#a62b63'; cx.strokeRect(x, y, w, h);
    cx.fillStyle = '#fff';
    for (const a of [0, 0.5, 1]) for (const b of [0, 0.5, 1]) {
      if (a === 0.5 && b === 0.5) continue;
      cx.fillRect(x + w * a - k, y + h * b - k, 2 * k, 2 * k);
      cx.strokeRect(x + w * a - k, y + h * b - k, 2 * k, 2 * k);
    }
  }
}

function paintGrid(vis, s, X, Y, dpr) {
  cx.lineWidth = dpr; cx.strokeStyle = '#1769c2';
  for (const i of vis) { const c = S.own[i]; cx.strokeRect(X(c.x), Y(c.y), c.w * s, c.h * s); }
  cx.lineWidth = 3 * dpr; cx.strokeStyle = '#f08a00';
  for (const p of S.pairs) {
    if (p.ok) continue;
    const c = S.own[p.b];
    cx.beginPath(); cx.moveTo(X(c.x), Y(c.y));
    cx.lineTo(X(c.x + (p.axis ? c.w : 0)), Y(c.y + (p.axis ? 0 : c.h)));
    cx.stroke();
  }
  const f = Math.max(10 * dpr, Math.min(28 * dpr, S.W * s * 0.2));
  cx.font = `600 ${f}px ${FONT}`; cx.textAlign = 'center'; cx.textBaseline = 'middle';
  cx.lineWidth = 3 * dpr; cx.strokeStyle = '#fff'; cx.fillStyle = '#123f75';
  for (const i of vis) {
    const c = S.own[i], a = X(c.x + c.w / 2), b = Y(c.y + c.h / 2);
    cx.strokeText(i + 1, a, b); cx.fillText(i + 1, a, b);
  }
}

// ---- マウスとキー ----
let drag = null;
const ptr = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const toImage = (m) => ({ x: (m.x - view.x) / view.s, y: (m.y - view.y) / view.s });
const within = (q, c, k = 0) => q.x >= c.x - k && q.y >= c.y - k && q.x < c.x + c.w + k && q.y < c.y + c.h + k;
const EDGE = 7; // 枠の辺をつかめる幅（px）
// その場所でつかめるもの：'bar'、枠の辺や角（'n' 'se' など）、'new'（範囲をこれから囲む）、'move'（枠の内側）、なし
function hitAt(m) {
  if (!S?.p || $('work').disabled) return null;
  const q = toImage(m), c = cropped();
  if (S.bar && within(q, S.bar)) return 'bar';
  if ($('cropOn').checked && !c) return 'new';
  let inside = false;
  if (c) {
    const x0 = view.x + c.x * view.s, x1 = x0 + c.w * view.s, y0 = view.y + c.y * view.s, y1 = y0 + c.h * view.s;
    if (m.x >= x0 - EDGE && m.x <= x1 + EDGE && m.y >= y0 - EDGE && m.y <= y1 + EDGE) {
      const near = (v, a, b, lo, hi) => { const d = Math.abs(v - a), e = Math.abs(v - b); return Math.min(d, e) > EDGE ? '' : d < e ? lo : hi; };
      const edge = near(m.y, y0, y1, 'n', 's') + near(m.x, x0, x1, 'w', 'e');
      if (edge) return edge;
      inside = true;
    }
  }
  if (S.bar && within(q, S.bar, 8 / view.s)) return 'bar';
  return inside && !$('nudge').checked ? 'move' : null;
}
// トリミングの範囲を囲むときのカーソル：白で縁取った赤い十字
const CROSS = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path d="M16 2v28M2 16h28" stroke="#fff" stroke-width="7" stroke-linecap="round"/><path d="M16 2v28M2 16h28" stroke="#e00018" stroke-width="3.5" stroke-linecap="round"/></svg>')}") 16 16, crosshair`;
const cursorOf = (h) => (!h ? 'grab' : h === 'new' ? CROSS : h === 'bar' || h === 'move' ? 'move' : `${h}-resize`);
const pick = (q) => S.own.findIndex((c) => within(q, c));

cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!S?.p || drag) return;
  const k = e.deltaMode ? 20 : 1;
  // ctrlKey が付くのは、トラックパッドのピンチ（または Ctrl＋ホイール）。このときだけ拡大・縮小する
  if (e.ctrlKey) { const m = ptr(e); zoomAt(Math.exp(-e.deltaY * k * 0.01), m.x, m.y); return; }
  // スクロールは移動。画像を見失わないように、端が少しは画面に残る所で止める
  const o = S.all, s = view.s, keep = 80;
  const lim = (v, d, a, len, size) => Math.max(Math.min(v, keep - (a + len) * s), Math.min(Math.max(v, size - keep - a * s), v - d));
  view.x = lim(view.x, e.deltaX * k, o.x, o.w, stage.clientWidth);
  view.y = lim(view.y, e.deltaY * k, o.y, o.h, stage.clientHeight);
  S.fresh = false;
  draw();
}, { passive: false });
cv.onpointerdown = (e) => {
  if (!S?.p || e.button) return;
  const m = ptr(e), q = toImage(m), hit = hitAt(m);
  cv.setPointerCapture(e.pointerId);
  if (hit === 'bar') { drag = { kind: 'bar', m, x: S.bar.x, y: S.bar.y }; return; }
  if (hit) { drag = { kind: 'crop', hit, m, q0: q, c: S.crop }; return; }
  const edit = $('nudge').checked && !$('work').disabled;
  const own = edit && sel >= 0 && within(q, { ...S.p[sel], w: S.W, h: S.H });
  drag = own ? { kind: 'tile', m, q, x: S.manual[sel].x, y: S.manual[sel].y } : { kind: 'pan', m, q: edit ? q : null, x: view.x, y: view.y };
};
cv.onpointermove = (e) => {
  const m = ptr(e);
  if (!drag) { cv.style.cursor = cursorOf(hitAt(m)); return; }
  const dx = m.x - drag.m.x, dy = m.y - drag.m.y;
  if (Math.hypot(dx, dy) > 3) drag.moved = true;
  if (!drag.moved) return;
  if (drag.kind === 'bar') {
    barPos = { x: drag.x + dx / view.s, y: drag.y + dy / view.s };
    $('place').value = 'free';
    refresh();
  } else if (drag.kind === 'crop') dragCrop(drag, toImage(m));
  else if (drag.kind === 'tile') {
    S.manual[sel] = { x: Math.round(drag.x + dx / view.s), y: Math.round(drag.y + dy / view.s) };
    $('undo').hidden = false;
    refresh();
  } else { view.x = drag.x + dx; view.y = drag.y + dy; S.fresh = false; draw(); }
};
cv.onpointerup = cv.onpointercancel = () => {
  if (drag && !drag.moved && drag.q && S?.p) { sel = pick(drag.q); draw(); }
  const d = drag;
  drag = null;
  if (d?.kind === 'crop' && d.moved && S?.p) {
    if (d.hit === 'new' && S.crop && Math.min(S.crop.w, S.crop.h) < 8) S.crop = null; // 手ぶれで囲んだだけの小さな範囲は無かったことにする
    commitCrop();
  }
};
$('grid').onchange = draw;
$('nudge').onchange = () => { sel = -1; $('nudgeHelp').hidden = !$('nudge').checked; draw(); };
$('undo').onclick = () => { S.manual = S.tiles.map(() => ({ x: 0, y: 0 })); $('undo').hidden = true; refresh(); };
addEventListener('keydown', (e) => {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!d || sel < 0 || !S?.p || $('work').disabled || e.target.matches?.('select, input[type=number]')) return;
  e.preventDefault();
  const k = e.shiftKey ? 10 : 1;
  S.manual[sel].x += d[0] * k; S.manual[sel].y += d[1] * k;
  $('undo').hidden = false;
  refresh();
});

// ---- カーソルを止めたときのアイコン ----
// バーの左端が全体表示、右端が全体表示の8倍か原寸の200%の大きいほう。同じ長さを動かせば同じ割合だけ変わる
const zoomRange = () => { const lo = fitScale(); return [lo, Math.max(lo * 8, 2 / (devicePixelRatio || 1))]; };
let pin = null; // カーソルを止めた場所：表示の中の位置 m と、画像の中の位置 q
const hideRest = installRestPop({
  area: cv,
  avoid: [$('zoom'), $('busy')],
  allowed: (x, y) => !!S?.p && !drag && [null, 'new', 'move'].includes(hitAt(ptr({ clientX: x, clientY: y }))),
  zoom: {
    get: () => {
      const [lo, hi] = zoomRange(), v = view.s * (devicePixelRatio || 1) * 100;
      return { t: Math.log(view.s / lo) / Math.log(hi / lo), label: `${v.toFixed(v < 10 ? 1 : 0)}%` };
    },
    start: (x, y) => { const m = ptr({ clientX: x, clientY: y }); pin = { m, q: toImage(m) }; },
    set: (t) => {
      if (!S?.p) return;
      if (t === 0) { S.fresh = true; fitView(); return; }
      const [lo, hi] = zoomRange();
      view.s = lo * (hi / lo) ** t;
      view.x = pin.m.x - pin.q.x * view.s; view.y = pin.m.y - pin.q.y * view.s;
      S.fresh = false;
      draw();
    },
  },
  menus: [
    { // 左下：いま使えるものだけを並べる
      icon: 'crop', title: 'トリミング', kind: 'icons', left: true, up: false,
      items: () => {
        const on = $('cropOn').checked, list = [];
        if ($('work').disabled) return { list };
        if (!on) list.push({ icon: 'start', text: 'トリミングを開始', run: startCrop });
        else list.push({ icon: 'cancel', text: 'トリミングを中止', run: endCrop });
        if (lastCrop && !cropped()) list.push({ icon: 'last', text: '前回の範囲を置く', run: restoreCrop });
        return { list };
      },
    },
    { // 左上：選ぶとすぐに保存する
      icon: 'save', title: '保存', kind: 'list', left: true, up: true,
      items: () => {
        if ($('work').disabled) return { list: [] };
        const f = $('shrink').value;
        return {
          head: `${cropped() ? '切り取った範囲' : '全体'}を保存${f > 1 ? `（1/${f}に縮小）` : ''}`,
          list: [...$('format').options].map((o) => ({ text: o.text, on: o.selected, run: () => { $('format').value = o.value; showSize(); save(); } })),
        };
      },
    },
  ],
});

// ---- 保存 ----
function barMask(b) {
  const c = new OffscreenCanvas(b.w, b.h).getContext('2d');
  paintBar(c, b, 0, 0);
  const d = c.getImageData(0, 0, b.w, b.h).data, alpha = new Uint8Array(b.w * b.h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = d[i * 4 + 3];
  return { x: b.x, y: b.y, w: b.w, h: b.h, alpha, color: b.color };
}

async function save() {
  const st = S, { format, quality, shrink } = saveOptions(), ext = { tiff: '.tif', png: '.png', jpeg: '.jpg' }[format], mime = `image/${format}`;
  const name = `${st.name}_stitched${cropped() ? '_crop' : ''}${shrink > 1 ? `_1-${shrink}` : ''}${ext}`;
  let sink = null, parts = [], ok = false;
  if (window.showSaveFilePicker) {
    try {
      const h = await showSaveFilePicker({ suggestedName: name, types: [{ description: '画像', accept: { [mime]: [ext] } }] });
      sink = await h.createWritable();
    } catch (e) {
      if (e.name !== 'AbortError') warn([`保存先を開けませんでした：${e.message}`]);
      return;
    }
  }
  const w = new Remote();
  saving = true;
  for (const id of ['work', 'pick', 'group']) $(id).disabled = true;
  $('cancel').hidden = false; $('cancel').onclick = () => w.stop();
  warn([]); busy('保存しています', 0);
  try {
    const job = {
      size: { w: st.W, h: st.H }, pos: st.p, channels: st.ch, bits: st.bits, out: st.out, clip: st.base, band: num('band'),
      bg: $('bg').value === 'white' ? st.white : 0, white: st.white, umpp: st.umpp, win: st.win, shrink, quality, overlay: st.bar && barMask(st.bar),
    };
    await w.call('save', { files: st.tiles.map((t) => t.file), format, job }, {
      onProgress: (p) => busy(`保存しています ${Math.round(p * 100)}%`, p),
      onChunk: async (u) => { if (sink) await sink.write(u); else parts.push(new Blob([u])); },
    });
    if (sink) await sink.close();
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(parts, { type: mime })); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    ok = true;
    busy('保存しました', 1);
    const my = token;
    setTimeout(() => { if (!saving && my === token) busy(''); }, 2500);
  } catch (e) {
    try { await sink?.abort(); } catch { /* 書きかけのファイルはブラウザが捨てる */ }
    busy('');
    warn([e.message === '中止しました' ? '保存を中止しました。' : `保存できませんでした：${e.message}`]);
  }
  w.stop(); parts = [];
  saving = false; $('cancel').hidden = true;
  for (const id of ['work', 'pick', 'group']) $(id).disabled = false;
  if (ok && S === st && $('cropOn').checked) endCrop();
}
$('save').onclick = save;
