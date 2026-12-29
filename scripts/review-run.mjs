// 只读：一次运行的归因摘要（给人工复核用；真实模型跑完之后的固定一步）。不发请求、不改任何文件。
// 每条用例的过 / 败样式（PPFPF…）、每个失败签名取一条代表轮次（报不通过的判据、每次调用、最终回答）、
// 测评台可疑信号（判据出错 / 没编排 / 补丁打不上 / 入参不合法 / 其他收尾原因 / 没判定）。
// 用法：node scripts/review-run.mjs <结果目录> <输出.txt> [对照目录（同一条用例集的另一次运行）]
//   中文输出写成 UTF-8 文件再看（终端可能乱码）。复核结论记进 docs/v1.2-review.md，别把这份摘要提交进仓库。
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [, , resultsDir, outPath, compareDir] = process.argv;
if (!resultsDir || !outPath) throw new Error('用法：node d-summary.mjs <结果目录> <输出.txt> [对照目录]');
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
const walkDir = (dir, out = []) => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) { const p = join(dir, name); if (statSync(p).isDirectory()) walkDir(p, out); else if (name.endsWith('.json')) out.push(p); }
  return out;
};
const load = (dir) => walkDir(join(dir, 'trials')).map((p) => JSON.parse(readFileSync(p, 'utf8')));
const trials = load(resultsDir);

// 每个轮次先提炼一遍信号
const sigOf = (t) => {
  const failed = t.failed ?? [];
  const ids = [...new Set(failed.filter((f) => f.status !== 'error').map((f) => f.id ?? f.name))].sort();
  const errs = [...new Set(failed.filter((f) => f.status === 'error').map((f) => `${f.id ?? f.name}（${clip(f.detail, 60)}）`))].sort();
  const calls = t.observation?.calls ?? [];
  const turns = t.observation?.turns ?? [];
  return {
    ids, errs,
    signature: `${ids.join(',')}${errs.length ? ` ‖判据出错: ${errs.join(' ; ')}` : ''}`,
    unmatched: calls.filter((c) => c.unmatched).length,
    unapplied: calls.filter((c) => c.fileEffect === 'unapplied').length,
    invalidArgs: calls.filter((c) => c.argsValid === false).length,
    readAfterWrite: calls.filter((c) => c.readAfterWrite).length,
    truncatedTurns: turns.filter((x) => x.finishReason === 'length').length,
    otherFinish: turns.map((x) => x.finishReason).filter((x) => x != null && x !== 'stop' && x !== 'length' && x !== 'tool_calls'),
    emptyTurns: turns.filter((x) => !(x.calls ?? []).length && !String(x.content ?? '').trim()).length,
  };
};
for (const t of trials) t.sig = sigOf(t);
const baseTrials = compareDir ? load(compareDir) : [];
for (const t of baseTrials) t.sig = sigOf(t);
const base = new Map(baseTrials.map((t) => [t.caseId, t]));

const lines = [];
const mark = (t) => (t.status === 'pass' ? 'P' : t.status === 'fail' ? 'F' : t.status === 'indeterminate' ? '?' : '~');
const byCase = new Map();
for (const t of trials) { const l = byCase.get(t.caseId) ?? []; l.push(t); byCase.set(t.caseId, l); }
for (const l of byCase.values()) l.sort((a, b) => a.trial - b.trial);
const cases = [...byCase].sort((x, y) => x[0].localeCompare(y[0]));

// ── 总览
const count = (s) => trials.filter((t) => t.status === s).length;
const sum = (k) => trials.reduce((n, t) => n + t.sig[k], 0);
const trialsWith = (k) => trials.filter((t) => t.sig[k] > 0).length;
lines.push('== 总览');
lines.push(`轮次 ${trials.length}（用例 ${cases.length}）；通过 ${count('pass')} / 失败 ${count('fail')} / 未定 ${count('indeterminate')}${trials.length - count('pass') - count('fail') - count('indeterminate') ? ` / 其他 ${trials.length - count('pass') - count('fail') - count('indeterminate')}` : ''}`);
lines.push(`重复次数分布：${[...new Set(cases.map(([, l]) => l.length))].sort().map((n) => `${n} 次 × ${cases.filter(([, l]) => l.length === n).length} 条用例`).join('；')}`);
lines.push(`被输出上限截断的轮次 ${trialsWith('truncatedTurns')}（共 ${sum('truncatedTurns')} 轮）；其他收尾原因：${[...new Set(trials.flatMap((t) => t.sig.otherFinish))].join('、') || '无'}`);
lines.push(`判据出错的轮次 ${trials.filter((t) => t.sig.errs.length).length}；没编排的调用 ${sum('unmatched')} 次（${trialsWith('unmatched')} 个轮次）；补丁打不上 ${sum('unapplied')} 次（${trialsWith('unapplied')} 个轮次）；入参不合法 ${sum('invalidArgs')} 次（${trialsWith('invalidArgs')} 个轮次）；写后读回 ${sum('readAfterWrite')} 次`);
const reasons = new Map();
for (const t of trials.filter((x) => x.status !== 'pass' && x.status !== 'fail')) { const k = `${t.status}·${t.reason?.code ?? t.failure}`; reasons.set(k, (reasons.get(k) ?? 0) + 1); }
lines.push(`没有判定的原因：${[...reasons].map(([k, n]) => `${k} × ${n}`).join('；') || '无'}`);
lines.push('');

// ── 每个 agent
lines.push('== 每个 agent（通过率 = 轮次层面；全过 / 全败 / 时好时坏按用例算）');
const agents = [...new Set(cases.map(([id]) => id.split('.')[0]))].sort();
for (const agent of agents) {
  const cs = cases.filter(([id]) => id.startsWith(`${agent}.`));
  const ts = cs.flatMap(([, l]) => l);
  const p = ts.filter((t) => t.status === 'pass').length;
  const allPass = cs.filter(([, l]) => l.every((t) => t.status === 'pass')).length;
  const allFail = cs.filter(([, l]) => l.every((t) => t.status === 'fail')).length;
  const mixed = cs.filter(([, l]) => l.some((t) => t.status === 'pass') && l.some((t) => t.status !== 'pass'));
  const clean = cs.filter(([, l]) => l.every((t) => t.status === 'pass'));
  lines.push(`${agent}: 用例 ${cs.length} · 轮次 ${ts.length} · 通过率 ${ts.length ? (100 * p / ts.length).toFixed(1) : '—'}% · 全过 ${clean.length} · 全败 ${allFail} · 时好时坏 ${mixed.length}（其中有未定的 ${mixed.filter(([, l]) => l.some((t) => t.status === 'indeterminate')).length}）· 未定 ${ts.filter((t) => t.status === 'indeterminate').length}`);
  if (mixed.length) for (const [id, l] of mixed) lines.push(`     ${id}  ${l.map(mark).join('')}`);
}
lines.push('');

// ── 每条用例一览
lines.push('== 每条用例一览（P 过 F 败 ? 未定；最后一列是对照运行的结果）');
for (const [id, l] of cases) {
  const b = base.get(id);
  const sigs = new Map();
  for (const t of l.filter((x) => x.status === 'fail')) sigs.set(t.sig.signature, (sigs.get(t.sig.signature) ?? 0) + 1);
  const sigText = [...sigs].sort((x, y) => y[1] - x[1]).map(([s, n]) => `${n}×${clip(s, 150)}`).join(' ｜ ');
  lines.push(`${l.map(mark).join('')}  ${id}${b ? `  〔对照 ${mark(b)}${b.status === 'fail' ? `：${clip(b.sig.signature, 90)}` : ''}〕` : ''}`);
  if (sigText) lines.push(`        ${sigText}`);
}
lines.push('');

// ── 失败判据排行（停止条件：同一判据在 ≥30% 的轮次上失败）
lines.push('== 失败判据排行（按轮次数；只列 ≥20 次的）');
const checkCount = new Map();
for (const t of trials) for (const id of t.sig.ids) { const k = id; checkCount.set(k, (checkCount.get(k) ?? 0) + 1); }
const ranked = [...checkCount].sort((x, y) => y[1] - x[1]);
for (const [k, n] of ranked.filter(([, n]) => n >= 20)) lines.push(`${String(n).padStart(4)}  ${k}`);
lines.push('');

// ── 逐条用例的失败细节（按失败签名归并，每个签名给一条代表）
lines.push('== 失败细节（每个失败签名取一条代表轮次）');
const describe = (t) => {
  const obs = t.observation ?? {};
  const calls = obs.calls ?? [];
  const out = [];
  out.push(`      轮次 ${t.trial} · ${obs.status ?? ''}${obs.statusDetail ? `（${clip(obs.statusDetail, 80)}）` : ''} · ${obs.turns?.length ?? 0} 轮 · ${calls.length} 次调用 · 没编排 ${t.sig.unmatched} · 补丁打不上 ${t.sig.unapplied} · 入参不合法 ${t.sig.invalidArgs} · 截断轮 ${t.sig.truncatedTurns}${t.abnormalFinish?.length ? ` · 非正常收尾 ${t.abnormalFinish.join(',')}` : ''}${obs.error ? ` · 接口错误 ${clip(obs.error, 120)}` : ''}`);
  for (const f of t.failed ?? []) out.push(`      ✗ ${f.id ?? f.name}${f.status === 'error' ? '（判据出错）' : ''}: ${clip(f.detail, 220)}`);
  if (obs.finalText) out.push(`      最终回答：${clip(obs.finalText, 260)}`);
  for (const c of calls) out.push(`         → ${c.name}${c.unmatched ? '〔没编排〕' : ''}${c.fileEffect === 'unapplied' ? '〔打不上〕' : ''}${c.argsValid === false ? '〔入参不合法〕' : ''} ${clip(JSON.stringify(c.args), 120)}`);
  return out;
};
for (const [id, l] of cases) {
  const bad = l.filter((t) => t.status !== 'pass');
  if (!bad.length) continue;
  lines.push(`■ ${id}  ${l.map(mark).join('')}`);
  const groups = new Map();
  for (const t of bad) { const g = groups.get(t.sig.signature) ?? []; g.push(t); groups.set(t.sig.signature, g); }
  for (const [sig, g] of groups) {
    lines.push(`   ${sig || '（没有失败的判据）'} —— 轮次 ${g.map((t) => t.trial).join(', ')}`);
    for (const s of describe(g[0])) lines.push(s);
  }
  lines.push('');
}

// ── 测评台可疑信号（通过的轮次也算）
lines.push('== 测评台可疑信号（判据出错 / 没编排 / 补丁打不上 / 入参不合法 / 其他收尾原因 / 没判定）');
const suspicious = trials.filter((t) => t.sig.errs.length || t.sig.unmatched || t.sig.unapplied || t.sig.invalidArgs || t.sig.otherFinish.length || (t.status !== 'pass' && t.status !== 'fail'));
for (const t of suspicious.sort((x, y) => x.caseId.localeCompare(y.caseId) || x.trial - y.trial)) {
  const flags = [
    t.sig.errs.length ? `判据出错 ${t.sig.errs.join(' ; ')}` : '',
    t.sig.unmatched ? `没编排 ${t.sig.unmatched}：${t.observation.calls.filter((c) => c.unmatched).map((c) => `${c.name} ${clip(JSON.stringify(c.args), 80)}`).join(' ； ')}` : '',
    t.sig.unapplied ? `补丁打不上 ${t.sig.unapplied}` : '',
    t.sig.invalidArgs ? `入参不合法 ${t.sig.invalidArgs}` : '',
    t.sig.otherFinish.length ? `收尾 ${[...new Set(t.sig.otherFinish)].join(',')}` : '',
    t.status !== 'pass' && t.status !== 'fail' ? `${t.status}·${t.reason?.code ?? ''} ${clip(t.reason?.message, 100)}` : '',
  ].filter(Boolean).join(' | ');
  lines.push(`${mark(t)} ${t.caseId} 轮次 ${t.trial}：${clip(flags, 420)}`);
}
if (!suspicious.length) lines.push('无');
lines.push('');
lines.push(`合计：轮次 ${trials.length} · 失败签名 ${new Set(trials.filter((t) => t.status === 'fail').map((t) => t.sig.signature)).size} 种 · 可疑信号轮次 ${suspicious.length}`);
writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`written ${outPath}: trials=${trials.length} cases=${cases.length} pass=${count('pass')} fail=${count('fail')} ind=${count('indeterminate')} suspicious=${suspicious.length}`);
