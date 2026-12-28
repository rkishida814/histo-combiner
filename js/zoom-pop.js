// カーソルを画像の上に 0.3 秒止めると、右下に虫眼鏡を出す。乗せると小さなバーになり、ドラッグで拡大・縮小する。
// slide-creator の web/zoom-pop.js（restZoom）と同じ動き。組織の上でも見えるように、あちらより濃くしてある。拡大の中心は、カーソルを止めた場所。
const WAIT = 300; // 止めてから出すまで（ミリ秒）
const STILL = 3; // この距離（px）までの揺れは、止まっているとみなす
const AWAY = 40; // 虫眼鏡からこの距離（px）より離れたら消す
const CLOSE = 500; // 折りたたんだあと、カーソルが遠くにあるときに消すまで（ミリ秒）
const GAP = 14; // カーソルとの間隔（px）
const OPEN = 232, HEIGHT = 28; // 開いたバーの大きさ（px、style.css と合わせる）

const HTML = '<span class="zp-icon" title="拡大・縮小"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/><path d="M11 8v6"/><path d="M8 11h6"/></svg></span><span class="zp-track"><span class="zp-line"></span><span class="zp-knob"></span></span><span class="zp-val"></span>';

/**
 * area: 画像を表示している要素。avoid: 重ねたくない要素
 * allowed(x, y): その場所（画面の座標）で出してよいか
 * get(): { t, label }（t はバーの位置 0〜1）。start(x, y): 中心を覚える。set(t): 倍率を変える
 * 戻り値は、虫眼鏡を消す関数
 */
export function installZoomPop({ area, avoid, allowed, get, start, set }) {
  const p = document.createElement('div');
  p.className = 'zoom-pop';
  p.hidden = true;
  p.innerHTML = HTML;
  document.body.append(p);
  const track = p.querySelector('.zp-track');
  let pos = null; // 最後に「動いた」とみなした位置
  let wait = null, shut = null, drag = false;
  let kept = false; // 折りたたんだ直後（CLOSE のあいだは、カーソルが遠くても消さない）

  const show = () => {
    const { t, label } = get();
    p.querySelector('.zp-knob').style.left = `${Math.max(0, Math.min(1, t)) * 100}%`;
    p.querySelector('.zp-val').textContent = label;
  };
  const near = (q) => {
    const r = p.getBoundingClientRect();
    return Math.hypot(Math.max(r.left - q.x, q.x - r.right, 0), Math.max(r.top - q.y, q.y - r.bottom, 0)) <= AWAY;
  };
  const hide = () => {
    clearTimeout(wait); clearTimeout(shut);
    drag = kept = false;
    p.hidden = true;
    p.classList.remove('open');
  };
  const arm = () => { clearTimeout(wait); wait = setTimeout(open, WAIT); };

  // カーソルの右下に出す。開いたバーが入らない・ほかの部品に重なるなら、左下・右上・左上
  function open() {
    if (!pos) return;
    const { x, y } = pos;
    if (!allowed(x, y)) { arm(); return; } // 読み込み中など。止まっているあいだは、出せるようになるのを待つ
    const b = area.getBoundingClientRect();
    const blocks = avoid.filter((e) => !e.hidden).map((e) => e.getBoundingClientRect());
    for (const strict of [true, false]) for (const [left, up] of [[false, false], [true, false], [false, true], [true, true]]) {
      const x0 = left ? x - GAP - OPEN : x + GAP, y0 = up ? y - GAP - HEIGHT : y + GAP, x1 = x0 + OPEN, y1 = y0 + HEIGHT;
      if (x0 < b.left || y0 < b.top || x1 > b.right || y1 > b.bottom) continue;
      if (strict && blocks.some((r) => x0 < r.right && r.left < x1 && y0 < r.bottom && r.top < y1)) continue;
      start(x, y);
      p.classList.toggle('left', left);
      Object.assign(p.style, { top: `${y0}px`, left: left ? 'auto' : `${x0}px`, right: left ? `${document.documentElement.clientWidth - x1}px` : 'auto' });
      p.hidden = false;
      return;
    }
  }
  const hideLater = () => {
    clearTimeout(shut);
    shut = setTimeout(() => {
      kept = false;
      if (drag || p.matches(':hover') || (pos && near(pos))) return;
      hide();
      if (pos) arm();
    }, CLOSE);
  };
  const fold = () => {
    if (drag) return;
    kept = true;
    p.classList.remove('open');
    hideLater();
  };

  p.addEventListener('mousedown', (e) => e.preventDefault()); // 入力欄などからフォーカスを奪わない
  p.addEventListener('mouseenter', () => { if (drag) return; clearTimeout(shut); p.classList.add('open'); show(); });
  p.addEventListener('mouseleave', fold);
  const slide = (e) => {
    const r = track.getBoundingClientRect();
    set(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
    show();
  };
  track.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    e.preventDefault();
    track.setPointerCapture(e.pointerId);
    drag = true;
    slide(e);
  });
  track.addEventListener('pointermove', (e) => { if (drag) slide(e); });
  const end = () => {
    if (!drag) return;
    drag = false;
    if (!p.matches(':hover')) fold();
  };
  for (const k of ['pointerup', 'pointercancel', 'lostpointercapture']) track.addEventListener(k, end);

  const down = () => { pos = null; hide(); };
  // ボタンを離した・ホイールを回し終えたあとは、カーソルを動かさなくても、また待つ
  const again = (e) => {
    hide();
    if (e.buttons || e.pointerType === 'touch') return;
    pos = { x: e.clientX, y: e.clientY };
    arm();
  };
  area.addEventListener('pointermove', (e) => {
    if (drag || e.pointerType === 'touch') return;
    if (e.buttons) { down(); return; }
    const q = { x: e.clientX, y: e.clientY };
    if (!p.hidden) {
      if (kept || near(q)) { pos = q; return; }
      hide();
    }
    if (pos && Math.hypot(q.x - pos.x, q.y - pos.y) <= STILL) return;
    pos = q;
    arm();
  });
  area.addEventListener('pointerdown', down);
  area.addEventListener('pointerup', again);
  area.addEventListener('wheel', again, { passive: true });
  area.addEventListener('pointerleave', () => { clearTimeout(wait); pos = null; if (!p.hidden) hideLater(); });
  window.addEventListener('keydown', down, true);
  window.addEventListener('resize', down);
  return hide;
}
