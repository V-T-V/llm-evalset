// 变异验证（只在临时副本里改，不碰项目文件）：把一处新逻辑改回旧写法 → 对应的新断言必须红。
// 用法：node scripts/mutate-safety.mjs <项目目录> <干净副本目录> <工作目录> <变异清单.json> <报告.json> [只跑这些 id，逗号分隔]
// 清单是一条条 { id, mode, file, from, to, expect }：把 <file> 里第一处 <from> 换成 <to>，跑 <mode>（selftest / validate / drift / preflight / audit），
// 输出里必须有一条红项含 <expect>。先在干净副本上把涉及的 mode 各跑一遍，不绿就不验。
// 副本不在工作区里：用 LLMEVAL_WORKSPACE 指回真实工作区根，drift / 自测里的真实档案核对才找得到兄弟项目的源码。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [project, clean, work, listFile, reportFile, only] = process.argv.slice(2);
const SKIP = new Set(['node_modules', 'results', '.git']);
const copyDir = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const s = path.join(from, e.name); const d = path.join(to, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
};
const main = () => {
fs.rmSync(clean, { recursive: true, force: true });
copyDir(project, clean);
const env = { ...process.env, LLMEVAL_WORKSPACE: path.resolve(project, '..') };
const run = (dir, mode) => {
  const r = spawnSync(process.execPath, [path.join(dir, 'llm-evalset.mjs'), mode], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 400_000, env });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { code: r.status, contract: (out.match(new RegExp(`========== llm-evalset: ${mode} \\| .+ ==========`)) ?? ['（没有契约行）'])[0], red: out.split('\n').filter((l) => l.includes('✗')).map((l) => l.trim().slice(0, 110)) };
};
const mutations = JSON.parse(fs.readFileSync(listFile, 'utf8')).filter((m) => only == null || only.split(',').includes(m.id));
const baselines = {};
for (const mode of [...new Set(mutations.map((m) => m.mode))]) {
  baselines[mode] = run(clean, mode);
  console.log(`干净副本 ${mode}：exit=${baselines[mode].code} ${baselines[mode].contract}`);
  if (baselines[mode].code !== 0) {
    for (const l of baselines[mode].red.slice(0, 4)) console.log(`    ${l}`);
    console.log('干净副本不绿，先修再验');
    process.exitCode = 1;
    return;
  }
}
const report = [];
let bad = 0;
for (const m of mutations) {
  fs.rmSync(work, { recursive: true, force: true });
  copyDir(clean, work);
  // 一条变异可以由几步组成（steps: [{ file, from, to }]）：比如"先放开第一道闸，再拆掉兜底的那一道"——单独拆兜底那道是看不出来的
  const steps = m.steps ?? [{ file: m.file, from: m.from, to: m.to }];
  let stale = null;
  for (const st of steps) {
    const text = fs.readFileSync(path.join(work, st.file), 'utf8');
    if (!text.includes(st.from)) { stale = st.file; break; }
    fs.writeFileSync(path.join(work, st.file), text.replace(st.from, st.to));
  }
  if (stale != null) { console.log(`✗ ${m.id}：锚点没找到（${stale}；用 node scripts/why-anchor.mjs <清单> <id> 查）`); report.push({ id: m.id, ok: false, why: `锚点没找到：${stale}` }); bad += 1; continue; }
  const r = run(work, m.mode);
  const ok = r.red.some((l) => l.includes(m.expect));
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${m.id}（${m.mode}）：exit=${r.code} ${r.contract}`);
  for (const l of r.red.slice(0, 4)) console.log(`    ${l}`);
  if (!ok) console.log(`    （没有一条红项含「${m.expect}」）`);
  report.push({ id: m.id, mode: m.mode, ok, contract: r.contract, red: r.red });
}
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
console.log(`\n合计 ${mutations.length} 个变异，抓到 ${mutations.length - bad} 个${bad > 0 ? `，没抓到 ${bad} 个` : ''}。`);
process.exitCode = bad > 0 ? 1 : 0;
};
main();
