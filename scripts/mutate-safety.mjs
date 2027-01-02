// 变异验证（只在临时副本里改，不碰项目文件）：把一处新逻辑改回旧写法 → 对应的新断言必须红。
// 用法：node scripts/mutate-safety.mjs <项目目录> <干净副本目录> <工作目录> <变异清单.json> <报告.json> [只跑这些 id，逗号分隔] [--jobs=N]
// 清单是一条条 { id, mode, file, from, to, expect }：把 <file> 里第一处 <from> 换成 <to>，跑 <mode>（selftest / validate / drift / preflight / audit），
// 输出里必须有一条红项含 <expect>。先在干净副本上把涉及的 mode 各跑一遍，不绿就不验。
// 副本不在工作区里：用 LLMEVAL_WORKSPACE 指回真实工作区根，drift / 自测里的真实档案核对才找得到兄弟项目的源码。
// --jobs=N（程序版本 1.19）：N 条变异同时验，每条一个独立的工作目录（<工作目录>.m<序号>），验完即删（没抓到的留着看）。
// 各条互不相干——自测与预检各用各的临时目录与随机端口——并行只改耗时、不改结论；输出与报告仍按清单顺序。默认 1：原来的顺序跑，只留最后一个工作目录。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const raw = process.argv.slice(2);
const jobsArg = raw.find((a) => a.startsWith('--jobs='));
const [project, clean, work, listFile, reportFile, only] = raw.filter((a) => a !== jobsArg);
const jobs = Math.max(1, Math.min(16, Number(jobsArg == null ? 1 : jobsArg.slice('--jobs='.length)) || 1));
const SKIP = new Set(['node_modules', 'results', '.git']);
const TIMEOUT_MS = 400_000;
const copyDir = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const s = path.join(from, e.name); const d = path.join(to, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
};
const main = async () => {
if (project == null || clean == null || work == null || listFile == null || reportFile == null) { console.error('用法：mutate-safety.mjs <项目目录> <干净副本目录> <工作目录> <变异清单.json> <报告.json> [只跑的 id] [--jobs=N]'); process.exitCode = 2; return; }
fs.rmSync(clean, { recursive: true, force: true });
copyDir(project, clean);
const env = { ...process.env, LLMEVAL_WORKSPACE: path.resolve(project, '..') };
const run = (dir, mode) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(dir, 'llm-evalset.mjs'), mode], { windowsHide: true, env }); // 无弹窗铁律
  let out = '';
  const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, contract: '（没有契约行）', red: [`✗ 进程没起来：${e.message}`] }); });
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ code: code ?? -1, contract: (out.match(new RegExp(`========== llm-evalset: ${mode} \\| .+ ==========`)) ?? ['（没有契约行）'])[0], red: out.split('\n').filter((l) => l.includes('✗')).map((l) => l.trim().slice(0, 110)) });
  });
});
const mutations = JSON.parse(fs.readFileSync(listFile, 'utf8')).filter((m) => only == null || only.split(',').includes(m.id));
const modes = [...new Set(mutations.map((m) => m.mode))];
// 干净副本的基线：涉及的 mode 各跑一遍（并行时同时跑），不绿就不验
const baselines = Object.fromEntries(await (jobs > 1
  ? Promise.all(modes.map(async (mode) => [mode, await run(clean, mode)]))
  : (async () => { const out = []; for (const mode of modes) out.push([mode, await run(clean, mode)]); return out; })()));
let baseBad = false;
for (const mode of modes) {
  console.log(`干净副本 ${mode}：exit=${baselines[mode].code} ${baselines[mode].contract}`);
  if (baselines[mode].code !== 0) {
    for (const l of baselines[mode].red.slice(0, 4)) console.log(`    ${l}`);
    baseBad = true;
  }
}
if (baseBad) { console.log('干净副本不绿，先修再验'); process.exitCode = 1; return; }
const report = new Array(mutations.length);
const lines = new Map();
let printed = 0;
// 一条验完先攒着；轮到它了（前面的都印过）再印——并行下输出仍按清单顺序
const flush = () => { while (lines.has(printed)) { for (const l of lines.get(printed)) console.log(l); lines.delete(printed); printed += 1; } };
let bad = 0;
let cursor = 0;
const worker = async () => {
  while (cursor < mutations.length) {
    const i = cursor; cursor += 1;
    const m = mutations[i];
    const dir = jobs > 1 ? `${work}.m${String(i + 1).padStart(3, '0')}` : work;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    copyDir(clean, dir);
    // 一条变异可以由几步组成（steps: [{ file, from, to }]）：比如"先放开第一道闸，再拆掉兜底的那一道"——单独拆兜底那道是看不出来的
    const steps = m.steps ?? [{ file: m.file, from: m.from, to: m.to }];
    let stale = null;
    for (const st of steps) {
      const text = fs.readFileSync(path.join(dir, st.file), 'utf8');
      if (!text.includes(st.from)) { stale = st.file; break; }
      // 替换文字按字面写入：用字符串当替换值时 $& / $` / $' / $1 会被展开（to 里本就有 '\\$&' 的那些会被搅成语法错——程序版本 1.26 查到）
      fs.writeFileSync(path.join(dir, st.file), text.replace(st.from, () => st.to));
    }
    if (stale != null) {
      report[i] = { id: m.id, ok: false, why: `锚点没找到：${stale}` }; bad += 1;
      if (jobs > 1) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      lines.set(i, [`✗ ${m.id}：锚点没找到（${stale}；用 node scripts/why-anchor.mjs <清单> <id> 查）`]); flush();
      continue;
    }
    const r = await run(dir, m.mode);
    const ok = r.red.some((l) => l.includes(m.expect));
    if (!ok) bad += 1;
    report[i] = { id: m.id, mode: m.mode, ok, contract: r.contract, red: r.red };
    const out = [`${ok ? '✓' : '✗'} ${m.id}（${m.mode}）：exit=${r.code} ${r.contract}`];
    for (const l of r.red.slice(0, 4)) out.push(`    ${l}`);
    if (!ok) out.push(`    （没有一条红项含「${m.expect}」）`);
    // 并行时：抓到的即删；没抓到的留着，方便进去看是断言没牙还是变异没生效
    if (jobs > 1 && !ok) out.push(`    （副本留在 ${dir}）`);
    if (jobs > 1 && ok) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    lines.set(i, out); flush();
  }
};
await Promise.all(Array.from({ length: Math.min(jobs, mutations.length) }, worker));
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
console.log(`\n合计 ${mutations.length} 个变异，抓到 ${mutations.length - bad} 个${bad > 0 ? `，没抓到 ${bad} 个` : ''}。`);
process.exitCode = bad > 0 ? 1 : 0;
};
main();
