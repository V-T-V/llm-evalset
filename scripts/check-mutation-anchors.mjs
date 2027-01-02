// 只读：变异清单里的锚点（from）还能不能在当前源码 / 用例文件里原样找到、且恰好出现一次（改写之后可能对不上）。
// 兼容单步（file/from）与多步（steps: [{file, from, to}]）。
// 用法：node scripts/check-mutation-anchors.mjs [<llm-evalset 根>] [清单.json]...
//   不给清单就核 scripts/ 下全部 mutations-*.json；有锚点对不上时退出 1。
//   改了被锚定的代码行、改写了用例文件之后先跑它：锚点找不到时变异工具只报"锚点没找到"，等于那一条变异没验。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const [, , rootArg, ...rest] = process.argv;
const root = rootArg != null && !rootArg.endsWith('.json') ? rootArg : join(here, '..');
const files = [...(rootArg != null && rootArg.endsWith('.json') ? [rootArg] : []), ...rest];
if (files.length === 0) files.push(...readdirSync(here).filter((f) => /^mutations-.*\.json$/.test(f)).sort().map((f) => join(here, f)));
const cache = new Map();
const srcOf = (file) => { if (!cache.has(file)) cache.set(file, readFileSync(join(root, file), 'utf8')); return cache.get(file); };
let bad = 0; let total = 0; let entries = 0;
for (const f of files) {
  const list = JSON.parse(readFileSync(isAbsolute(f) ? f : join(root, f), 'utf8'));
  for (const m of list) {
    entries += 1;
    const steps = m.steps ?? ((typeof m.file === 'string' && typeof m.from === 'string') ? [{ file: m.file, from: m.from }] : []);
    if (steps.length === 0) { console.log(`（跳过没有 file/from 的条目 ${m.id}：键 ${Object.keys(m).join(',')}）`); continue; }
    // 多步变异的后一步作用在前一步改过的文本上：按顺序在内存里逐个替换再核对
    const working = new Map();
    steps.forEach((st, i) => {
      total += 1;
      const cur = working.get(st.file) ?? srcOf(st.file);
      const n = cur.split(st.from).length - 1;
      if (n !== 1) { bad += 1; console.log(`!! ${f.split(/[\\/]/).pop()} ${m.id}${steps.length > 1 ? `[${i}]` : ''}：${st.file} 里 from 出现 ${n} 次`); }
      // 与 mutate-safety.mjs 同一写法：替换文字按字面（字符串替换值里的 $& / $` / $' 会被展开）
      working.set(st.file, cur.replace(st.from, () => st.to ?? ''));
    });
  }
}
console.log(`共 ${entries} 条变异、${total} 个锚点，对不上 ${bad} 个（${files.length} 份清单）`);
if (bad > 0) process.exitCode = 1;
