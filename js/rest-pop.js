// カーソルを画像の上に 0.3 秒止めると、まわりにアイコンを出す：右下が拡大・縮小、左下がトリミング、左上が保存。
// 乗せると、その場でバーや選択肢に開く。出し方と消し方は slide-creator の web/zoom-pop.js（restZoom）と同じ。
// 組織の上でも見えるように、あちらより濃くしてある。
const WAIT = 300; // 止めてから出すまで（ミリ秒）
const STILL = 3; // この距離（px）までの揺れは、止まっているとみなす
const AWAY = 40; // どのアイコンからもこの距離（px）より離れたら消す
const CLOSE = 500; // 折りたたんだあと、カーソルが遠くにあるときに消すまで（ミリ秒）
const GAP = 14; // カーソルとの間隔（px）
const ICON = 28; // 閉じたアイコンの大きさ（px、style.css と合わせる）

const svg = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICONS = {
  zoom: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4M11 8v6M8 11h6"/>',
  crop: '<path d="M7 2v15h15M2 7h15v15"/>',
  start: '<path d="M3 7V3h4M17 3h4v4M21 17v4h-4M7 21H3v-4M12 8v8M8 12h8"/>',
  cancel: '<path d="M6 6l12 12M18 6L6 18"/>',
  last: '<path d="M4 4v5h5"/><path d="M4.5 9a8 8 0 1 1-.5 5"/><path d="M9 11h6v4H9z"/>',
  save: '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>',
};

/**
 * area: 画像を表示している要素。avoid: 重ねたくない要素
 * allowed(x, y): その場所（画面の座標）で出してよいか
 * zoom: { get(), start(x, y), set(t) }。get は { t, label }（t はバーの位置 0〜1）、start は中心を覚える、set は倍率を変える
 * menus: [{ icon, title, left, up, kind, items() }]。left / up はカーソルのどちら側か。
 *   items() は { head, list: [{ icon, text, on, run }] }。list が空なら、そのアイコンは出さない。kind は 'icons'（アイコンだけ）か 'list'（文字の一覧）
 * 戻り値は、すべて消す関数
 */
export function installRestPop({ area, avoid, allowed, zoom, menus }) {
  const make = (icon, title, cls) => {
    const el = document.createElement('div');
    el.className = `rest-pop ${cls}`;
    el.hidden = true;
    el.innerHTML = `<span class="rp-icon" title="${title}">${svg(ICONS[icon])}</span>`;
    document.body.append(el);
    return el;
  };
  const z = { el: make('zoom', '拡大・縮小', 'zoom'), left: false, up: false };
  z.el.insertAdjacentHTML('beforeend', '<span class="zp-track"><span class="zp-line"></span><span class="zp-knob"></span></span><span class="zp-val"></span>');
  const track = z.el.querySelector('.zp-track');
  const pops = [z, ...menus.map((m) => {
    const el = make(m.icon, m.title, m.kind), body = document.createElement('div');
    body.className = 'rp-items';
    el.append(body);
    return { ...m, el, body };
  })];
  let pos = null; // 最後に「動いた」とみなした位置
  let wait = null, shut = null, drag = false;
  let kept = false; // 折りたたんだ直後（CLOSE のあいだは、カーソルが遠くても消さない）

  const shown = () => pops.some((p) => !p.el.hidden);
  const hovered = () => pops.some((p) => p.el.matches(':hover'));
  const show = () => {
    const { t, label } = zoom.get();
    z.el.querySelector('.zp-knob').style.left = `${Math.max(0, Math.min(1, t)) * 100}%`;
    z.el.querySelector('.zp-val').textContent = label;
  };
  const near = (q) => pops.some(({ el }) => {
    if (el.hidden) return false;
    const r = el.getBoundingClientRect();
    return Math.hypot(Math.max(r.left - q.x, q.x - r.right, 0), Math.max(r.top - q.y, q.y - r.bottom, 0)) <= AWAY;
  });
  const fold = () => {
    for (const { el } of pops) el.classList.remove('open', 'off');
    for (const p of pops) if (p.at) put(p, false, false);
  };
  const hide = () => {
    clearTimeout(wait); clearTimeout(shut);
    drag = kept = false;
    fold();
    for (const p of pops) { p.el.hidden = true; p.at = null; }
  };
  const arm = () => { clearTimeout(wait); wait = setTimeout(appear, WAIT); };

  function fill(p) {
    const { head, list } = p.items();
    p.body.replaceChildren(...list.map((it) => {
      const b = document.createElement('button');
      b.type = 'button';
      if (it.icon) { b.innerHTML = svg(ICONS[it.icon]); b.setAttribute('aria-label', it.text); b.dataset.tip = it.text; } else b.textContent = it.text;
      if (it.on) b.classList.add('on');
      b.onclick = () => { pos = null; hide(); it.run(); };
      return b;
    }));
    if (head) p.body.prepend(Object.assign(document.createElement('p'), { textContent: head }));
    return list.length > 0;
  }

  // アイコンの場所を固定したまま、left / up の向きへ開く
  function put({ el, at }, left, up) {
    const d = document.documentElement;
    Object.assign(el.style, {
      left: left ? 'auto' : `${at.x}px`, right: left ? `${d.clientWidth - at.x - ICON}px` : 'auto',
      top: up ? 'auto' : `${at.y}px`, bottom: up ? `${d.clientHeight - at.y - ICON}px` : 'auto',
    });
    el.classList.toggle('left', left);
    el.classList.toggle('up', up);
  }

  // まず決まった側に置き、画面の端などで置けないものは、空いている側へ回す
  function appear() {
    if (!pos) return;
    const { x, y } = pos;
    if (!allowed(x, y)) { arm(); return; } // 読み込み中など。止まっているあいだは、出せるようになるのを待つ
    const b = area.getBoundingClientRect();
    const blocks = avoid.filter((e) => !e.hidden).map((e) => e.getBoundingClientRect());
    const taken = [];
    const hit = (u, v, r) => u < r.right && r.left < u + ICON && v < r.bottom && r.top < v + ICON;
    const tryAt = (p, left, up, step, strict) => {
      const far = GAP + step * (ICON + 4), u = left ? x - far - ICON : x + far, v = up ? y - GAP - ICON : y + GAP;
      if (u < b.left || v < b.top || u + ICON > b.right || v + ICON > b.bottom) return false;
      if (taken.some((r) => hit(u, v, r)) || (strict && blocks.some((r) => hit(u, v, r)))) return false;
      p.at = { x: u, y: v };
      taken.push({ left: u, top: v, right: u + ICON, bottom: v + ICON });
      return true;
    };
    const use = pops.filter((p) => { p.at = null; return p === z || fill(p); });
    for (const p of use) tryAt(p, p.left, p.up, 0, true);
    for (const p of use) {
      const sides = [[p.left, p.up], [!p.left, p.up], [p.left, !p.up], [!p.left, !p.up]];
      for (const strict of [true, false]) for (const step of [0, 1, 2]) for (const [l, u] of sides) if (!p.at) tryAt(p, l, u, step, strict);
      if (!p.at) continue;
      put(p, false, false);
      p.el.hidden = false;
    }
    zoom.start(x, y);
  }

  const hideLater = () => {
    clearTimeout(shut);
    shut = setTimeout(() => {
      kept = false;
      if (drag || hovered() || (pos && near(pos))) return;
      hide();
      if (pos) arm();
    }, CLOSE);
  };
  const leave = () => {
    if (drag) return;
    kept = true;
    fold();
    hideLater();
  };

  for (const p of pops) {
    p.el.addEventListener('mousedown', (e) => e.preventDefault()); // 入力欄などからフォーカスを奪わない
    p.el.addEventListener('mouseenter', () => {
      if (drag || !p.at) return;
      clearTimeout(shut);
      for (const o of pops) o.el.classList.toggle('off', o !== p);
      p.el.classList.add('open');
      if (p === z) show();
      const b = area.getBoundingClientRect(), w = p.el.offsetWidth, h = p.el.offsetHeight;
      const canLeft = p.at.x + ICON - w >= b.left, canRight = p.at.x + w <= b.right;
      put(p, p.left ? canLeft : !canRight, p.at.y + h > b.bottom);
      p.el.classList.toggle('tip-right', p.at.x - 190 < b.left);
    });
    p.el.addEventListener('mouseleave', leave);
  }

  const slide = (e) => {
    const r = track.getBoundingClientRect();
    zoom.set(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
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
    if (!z.el.matches(':hover')) leave();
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
    if (shown()) {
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
  area.addEventListener('pointerleave', () => { clearTimeout(wait); pos = null; if (shown()) hideLater(); });
  window.addEventListener('keydown', down, true);
  window.addEventListener('resize', down);
  return hide;
}
