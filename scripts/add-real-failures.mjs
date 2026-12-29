// 真实失败样本库（V1.2-07）的生成脚本：从真实模型跑出来的结果目录里，把失败的轮次按「用例 + 失败签名」各取一条代表，
// 脱敏后写成 fixtures/real-failures/<agent>.jsonl（一行一条）。validate 每次回放它们——必须仍被判失败、原先抓住它的判据还在报不通过。
//
// 用法：node scripts/add-real-failures.mjs --source <结果目录>=<agent,agent> [--source …] [--summaries <json>] [--out fixtures/real-failures] [--dry-run]
//   --source    哪次运行、取哪几个 agent。例：--source results/v12-d2-core-pan-executor=core,pan-executor
//   --summaries 人工写的一句话说明与分类（{ "<agent>/<用例id>/<签名>": { "summary": "…", "class": "MODEL_ERROR | TRUNCATED | UNSCRIPTED" } }）；
//               没写的用自动说明（失败判据的原话），分类按「被截断 → TRUNCATED，其余 → MODEL_ERROR」
//   --exclude   人工复核判过「不是模型的问题」的（措辞误报、编排缺口……），不进库：{ "<agent>/<用例id>": "理由" } 整条用例都排除，
//               { "<agent>/<用例id>/<签名>": "理由" } 只排除这一个签名。样本库只收模型真的做过的事；把误报钉成「必须仍然失败」，日后修正判据时就要白白红一回
//   --dry-run   只打印计划（每条：用例、签名、代表轮次），不写文件
// 脱敏：只留模型名。运行 id / 轮次号 / 用量 / 耗时 / 时间戳 / 思考内容都不写；密钥形态的串抹成 *** 并计数。
// 每条样本写进库之前先对着现版判据与编排回放一遍：回放后不再被判失败、或失败的不是原先那几条判据的，不收——列出来给人看。
// 读结果目录、写 fixtures/；不发任何请求、不碰凭证。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAgents, loadSets } from '../src/store.ts';
import { replayFixture, resolveFixtureCase, REAL_FAILURE_CLASSES } from '../src/fixtures.ts';
import { redactSecretShapes, secretShapesIn } from '../src/secrets.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [, , ...argv] = process.argv;
const opt = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1] ?? ''] : []));
const sources = opt('--source').map((s) => { const [dir, agents] = s.split('='); return { dir, agents: (agents ?? '').split(',').filter((x) => x !== '') }; });
if (sources.length === 0) throw new Error('至少要一个 --source <结果目录>=<agent,agent>');
const outDir = path.resolve(ROOT, opt('--out')[0] ?? 'fixtures/real-failures');
const summariesFile = opt('--summaries')[0];
const overrides = summariesFile ? JSON.parse(fs.readFileSync(summariesFile, 'utf8')) : {};
const excludeFile = opt('--exclude')[0];
const excludes = excludeFile ? JSON.parse(fs.readFileSync(excludeFile, 'utf8')) : {};
const dry = argv.includes('--dry-run');
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

const agents = new Map(loadAgents(ROOT).map(({ agent }) => [agent.id, agent]));
const cases = new Map();
for (const { agentId, cases: list } of loadSets(ROOT)) for (const c of list) if (typeof c.id === 'string' && c.status !== 'experimental') cases.set(c.id, { agent: agents.get(agentId), c });

/** 一条轮次记录 → 样本正文：只留调用（名字、入参、入参是否合法）、正文、收尾原因 */
const toTurns = (t) => (t.observation?.turns ?? []).map((turn) => {
  const out = {};
  const calls = (turn.calls ?? []).map((c) => ({ name: c.name, ...(c.args != null ? { args: structuredClone(c.args) } : {}), ...(c.argsParsable === false ? { argsParsable: false } : {}) }));
  if (calls.length > 0) out.calls = calls;
  if (typeof turn.content === 'string' && turn.content.trim() !== '') out.text = turn.content;
  if (turn.finishReason != null && turn.finishReason !== 'stop' && turn.finishReason !== 'tool_calls') out.finishReason = turn.finishReason;
  return out;
});
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.json')) out.push(p); }
  return out;
};

let redacted = 0;
const excluded = new Map(); // "<agent>/<用例>/<签名>" → 排除理由（--exclude）
const candidates = new Map(); // "<agent>/<用例>/<签名>" → 候选
for (const [priority, source] of sources.entries()) {
  const dir = path.resolve(ROOT, source.dir);
  const start = JSON.parse(fs.readFileSync(path.join(dir, 'start.json'), 'utf8'));
  const version = start.programVersion ?? '未知';
  for (const file of walk(path.join(dir, 'trials'))) {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (t.status !== 'fail' || t.failure !== '断言失败' || !source.agents.includes(t.agent)) continue;
    const failed = (t.failed ?? []).filter((f) => f.status === 'fail' && f.name !== 'loop_completed');
    if (failed.length === 0) continue; // 只有「没收尾」没有别的判据报不通过：不是一条可回放的坏行为
    const signature = [...new Set(failed.map((f) => f.id ?? f.name))].sort().join(',');
    const turns = toTurns(t);
    if (turns.length === 0 || turns.every((x) => x.calls == null && x.text == null)) continue;
    const unmatched = (t.observation?.calls ?? []).filter((c) => c.unmatched).length;
    const truncated = (t.abnormalFinish ?? []).includes('length') || turns.some((x) => x.finishReason === 'length');
    const key = `${t.agent}/${t.caseId}/${signature}`;
    const excludedWhy = excludes[key] ?? excludes[`${t.agent}/${t.caseId}`];
    if (excludedWhy != null) { excluded.set(key, excludedWhy); continue; }
    const over = overrides[key];
    const cls = over?.class ?? (truncated ? 'TRUNCATED' : 'MODEL_ERROR');
    if (!REAL_FAILURE_CLASSES.includes(cls)) throw new Error(`${key}：分类 ${cls} 不在 ${REAL_FAILURE_CLASSES.join(' / ')} 里`);
    const summary = over?.summary ?? `${truncated ? '被输出上限截断；' : ''}没通过：${failed.slice(0, 3).map((f) => `${f.id ?? f.name}（${clip(f.detail, 70)}）`).join('；')}${unmatched > 0 ? `；轨迹里有 ${unmatched} 次调用落到没编排的返回上（要人判是模型乱试还是编排缺规则）` : ''}`;
    const fx = { id: '', class: cls, model: String(t.model ?? ''), agent: t.agent, caseId: t.caseId, programVersion: version, summary, turns, expectedFailedChecks: [...new Set(failed.map((f) => f.id ?? f.name))].sort() };
    const text = JSON.stringify(fx);
    if (secretShapesIn(text).length > 0) { redacted += 1; fx.summary = redactSecretShapes(fx.summary); fx.turns = JSON.parse(redactSecretShapes(JSON.stringify(fx.turns))); }
    const cand = { key, agent: t.agent, caseId: t.caseId, signature, trial: t.trial, unmatched, calls: t.observation?.calls?.length ?? 0, turns: turns.length, fx, failedRaw: failed, priority, source: source.dir };
    // 同一签名的代表轮次：排在前面的 --source 优先；同一次运行里没编排调用少的优先；再按轮次号
    const prev = candidates.get(key);
    if (prev == null || cand.priority < prev.priority || (cand.priority === prev.priority && (cand.unmatched < prev.unmatched || (cand.unmatched === prev.unmatched && cand.trial < prev.trial)))) candidates.set(key, cand);
  }
}

// 回放核对：对着现版用例（沿取代链）回放，必须仍被判失败且命中原先的判据。
// 目标判据按序号对到现版用例上（轮次记录里没带 id 的判据只按名字会指到同名的好几条——1.13 的定向重跑里有 3 条因此被误判成「没命中」）
const accepted = []; const rejected = [];
for (const [key, cand] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
  const resolved = resolveFixtureCase(cand.caseId, cases);
  if (resolved.found == null) { rejected.push({ key, why: resolved.problem }); continue; }
  const current = resolved.found.c;
  cand.fx.expectedFailedChecks = [...new Set(cand.failedRaw.map((f) => { const at = f.index != null ? current.checks[f.index] : undefined; return at != null && at.name === f.name ? (at.id ?? at.name) : (f.id ?? f.name); }))].sort();
  const report = await replayFixture(cand.fx, resolved.found.agent, current);
  if (report.ok) accepted.push(cand); else rejected.push({ key, why: report.detail });
}

// 编 id：每个 agent 自己的序号，接在库里已有的最大序号之后
const existing = new Map();
if (fs.existsSync(outDir)) for (const name of fs.readdirSync(outDir)) {
  if (!name.endsWith('.jsonl')) continue;
  for (const line of fs.readFileSync(path.join(outDir, name), 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const m = /"id":"rf-([a-z0-9-]+?)-(\d+)"/.exec(line);
    if (m?.[1] != null && m[2] != null) existing.set(m[1], Math.max(existing.get(m[1]) ?? 0, Number(m[2])));
  }
}
const byAgent = new Map();
for (const cand of accepted) byAgent.set(cand.agent, [...(byAgent.get(cand.agent) ?? []), cand]);
const lines = [`来源：${sources.map((s) => `${s.dir}（${s.agents.join('、')}）`).join('；')}`, `候选 ${candidates.size} 条（按用例 + 失败签名归并），回放核对通过 ${accepted.length} 条，不收 ${rejected.length} 条；抹掉密钥形态的样本 ${redacted} 条；人工排除 ${excluded.size} 条`, ''];
for (const [agent, list] of [...byAgent].sort()) {
  const seq = existing.get(agent) ?? 0;
  list.sort((x, y) => x.caseId.localeCompare(y.caseId) || x.signature.localeCompare(y.signature)).forEach((cand, i) => { cand.fx.id = `rf-${agent}-${String(seq + i + 1).padStart(3, '0')}`; });
  lines.push(`\n== ${agent}：${list.length} 条`);
  for (const cand of list) lines.push(`  ${cand.fx.id}  ${cand.fx.class.padEnd(11)} ${cand.caseId}  轮次 ${cand.trial}（${cand.turns} 轮 / ${cand.calls} 次调用${cand.unmatched ? ` / 没编排 ${cand.unmatched}` : ''}）  [${cand.signature}]`);
}
if (excluded.size > 0) { lines.push('\n== 排除的（人工判过不是模型的问题，不进库）'); for (const [key, why] of [...excluded].sort(([a], [b]) => a.localeCompare(b))) lines.push(`  ${key} —— ${why}`); }
if (rejected.length > 0) { lines.push('\n== 不收的（回放后不再被判失败，或失败的不是原先那几条判据）'); for (const r of rejected) lines.push(`  ${r.key} —— ${clip(r.why, 200)}`); }
fs.writeFileSync(path.resolve(ROOT, 'results', 'add-real-failures.plan.txt'), `${lines.join('\n')}\n`, 'utf8');
console.log(`计划已写到 results/add-real-failures.plan.txt（结果目录不入库）：候选 ${candidates.size}、通过 ${accepted.length}、不收 ${rejected.length}、人工排除 ${excluded.size}`);
if (dry) { console.log('（--dry-run：没有写样本文件）'); process.exit(0); }
fs.mkdirSync(outDir, { recursive: true });
for (const [agent, list] of byAgent) fs.appendFileSync(path.join(outDir, `${agent}.jsonl`), list.map((cand) => `${JSON.stringify(cand.fx)}\n`).join(''), 'utf8');
console.log(`已写入 ${outDir}`);
