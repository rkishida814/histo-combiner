// js / css の読み込み先に、中身から作った版番号（?v=…）を付ける。
// GitHub Pages のファイルはブラウザに10分残るため、これが無いと、更新直後に再読み込みしても古い版が動く。
// 使い方：コミットの前に npm run stamp。--check を付けると、書き換えずに確かめるだけ（npm test で使う）
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = new URL('./', import.meta.url);
const files = ['index.html', 'style.css', ...readdirSync(new URL('js/', root)).filter((f) => /^[^.].*\.js$/.test(f)).sort().map((f) => `js/${f}`)];
const old = files.map((f) => readFileSync(new URL(f, root), 'utf8'));
const bare = old.map((s) => s.replace(/\?v=[0-9a-f]+/g, '').replace(/(id="ver">)[^<]*/, '$1'));
const v = createHash('sha256').update(bare.join('\0')).digest('hex').slice(0, 8);
const out = bare.map((s, i) => (files[i] === 'index.html'
  ? s.replace(/(href="style\.css|src="js\/app\.js)"/g, `$1?v=${v}"`).replace('id="ver">', `id="ver">版 ${v}`)
  : s.replace(/((?:from |new URL\()'\.\/[\w-]+\.js)'/g, `$1?v=${v}'`)));
const changed = files.filter((_, i) => out[i] !== old[i]);
if (process.argv.includes('--check')) {
  if (changed.length) { console.error(`版番号が古いままです。npm run stamp を実行してください：${changed.join(', ')}`); process.exit(1); }
} else files.forEach((f, i) => { if (out[i] !== old[i]) writeFileSync(new URL(f, root), out[i]); });
console.log(`版 ${v}`);
