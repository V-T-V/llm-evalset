// 题面近重复台账的核对与离线量化（V1.25-04）。不发请求、不改任何文件（--write 指定的输出除外）。
// 用法：node scripts/neardup-weights.mjs --check                         跑一遍 validate，台账对对子与用例文件核对；有问题退出 1
//       node scripts/neardup-weights.mjs --write docs/v125-neardup.md    离线合成配对数据的量化结果（分母、区间、分数差、胜负）写成 markdown
//       node scripts/neardup-weights.mjs --stats                        只打印分母表
// 量化用的是合成数据，不是任何模型的实测结果：每个 agent 的有效用例按台账连成簇，簇内结果同涨同跌（相关系数按台账的 high / mid），
// 期望互斥的簇（ND-04）造成「过这条就不过那条」；模型的「水平」是每条用例的通过概率（按难度微调）。随机数固定种子，重跑逐位相同。
// 三种计分对照：keep（现状，每条用例算一道题、区间按用例数算）、even（台账建议：同簇合计一道题、区间按簇算）、half（同簇各算半道）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAll } from '../src/validate.ts';
import { loadNearDupLedger, nearDupComponents, nearDupWeights, neardupLedgerProblems } from '../src/neardup.ts';
import { signTest, weightedInterval } from '../src/stats.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [, , mode = '--stats', target] = process.argv;
if (!['--check', '--write', '--stats'].includes(mode)) throw new Error('用法：node scripts/neardup-weights.mjs --check | --write <输出.md> | --stats');
if (mode === '--write' && (target == null || !target.endsWith('.md'))) throw new Error('--write 要给一个 .md 输出路径');

const SEED = 20260101;
const RUNS = 4000;
const CMP_RUNS = 3000;
const SKILLS = [0.5, 0.7, 0.85];
const SCENARIOS = [['两个模型水平相同', 0.7, 0.7], ['A 比 B 高 0.10', 0.8, 0.7], ['A 比 B 高 0.20', 0.9, 0.7]];
const RHO = { high: 0.9, mid: 0.5, low: 0.2 };
const OFF = { easy: 0.1, medium: 0, hard: -0.15 };
const WEIGHTINGS = ['keep', 'even', 'half'];

const ledger = loadNearDupLedger(ROOT);
const report = await validateAll(ROOT);
const cases = new Map();
const activeByAgent = new Map();
for (const agent of fs.readdirSync(path.join(ROOT, 'sets')).sort()) {
  const dir = path.join(ROOT, 'sets', agent);
  if (!fs.statSync(dir).isDirectory()) continue;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    for (const c of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) {
      cases.set(c.id, { agent, c });
      if (c.status == null) { if (!activeByAgent.has(agent)) activeByAgent.set(agent, []); activeByAgent.get(agent).push(c.id); }
    }
  }
}
const problems = neardupLedgerProblems(ledger, report.stats.nearDuplicates, cases);
const components = nearDupComponents(report.stats.nearDuplicates);

// ---- 分母：每个 agent / 维度的用例数与合计权重 ----
const weightsOf = (agent, name) => {
  const ids = activeByAgent.get(agent) ?? [];
  const w = new Map(ids.map((id) => [id, 1]));
  for (const cl of ledger.clusters) {
    if (cl.agent !== agent) continue;
    const each = name === 'keep' ? 1 : name === 'even' ? (cl.weighting === 'even' ? 1 / cl.cases.length : 1) : cl.weighting === 'even' ? 0.5 : 1;
    for (const id of cl.cases) w.set(id, each);
  }
  return w;
};
const denominatorRows = [];
for (const [agent, ids] of activeByAgent) {
  const w = nearDupWeights(ledger, ids);
  const dims = new Map();
  for (const id of ids) { const d = cases.get(id).c.dimension; const e = dims.get(d) ?? [0, 0]; e[0] += 1; e[1] += w.get(id) ?? 1; dims.set(d, e); }
  const total = ids.reduce((s, id) => s + (w.get(id) ?? 1), 0);
  denominatorRows.push({ agent, cases: ids.length, weight: total, inClusters: ids.filter((id) => (w.get(id) ?? 1) !== 1).length, dims: [...dims].map(([d, v]) => [d, v[0], v[1]]).sort((x, y) => x[0].localeCompare(y[0])) });
}

if (mode === '--check' || mode === '--stats') {
  for (const p of problems) console.log(`✗ ${p}`);
  console.log(`对子 ${report.stats.nearDuplicates.length}（题面完全相同 ${report.stats.nearDuplicates.filter((p) => p.identical).length}）· 簇 ${components.length} · 台账记录 ${ledger.pairs.length} 条 · 问题 ${problems.length} 处`);
  for (const r of denominatorRows) console.log(`${r.agent}: 用例 ${r.cases}（其中在簇里 ${r.inClusters}）→ 合计权重 ${r.weight.toFixed(2)} | ${r.dims.map(([d, n, s]) => `${d} ${n}→${s.toFixed(2)}`).join(' · ')}`);
  if (problems.length === 0) console.log('✓ 近重复台账与 validate 报出的对子、用例文件对得上');
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (mode === '--write') {
  // ---- 合成数据 ----
  const rng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const normal = (rand) => { const u = Math.max(rand(), 1e-12); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); };
  const erf = (x) => { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; };
  const phi = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const pOf = (id, skill) => clamp(skill + OFF[cases.get(id).c.difficulty] ?? 0, 0.02, 0.98);
  const unitsOf = (agent) => {
    const inCluster = new Set(ledger.clusters.filter((cl) => cl.agent === agent).flatMap((cl) => cl.cases));
    return [
      ...ledger.clusters.filter((cl) => cl.agent === agent).map((cl) => ({ id: cl.id, cases: cl.cases, rho: cl.exclusive ? 1 : RHO[cl.correlation], exclusive: cl.exclusive === true, weighting: cl.weighting })),
      ...(activeByAgent.get(agent) ?? []).filter((id) => !inCluster.has(id)).map((id) => ({ id, cases: [id], rho: 0, exclusive: false, weighting: 'none' })),
    ];
  };
  const draw = (units, skill, rand) => {
    const out = new Map();
    for (const u of units) {
      if (u.exclusive) { const ask = rand() < 0.5; out.set(u.cases[0], ask ? 0 : 1); out.set(u.cases[1], ask ? 1 : 0); continue; }
      const zg = normal(rand);
      for (const id of u.cases) { const x = phi(Math.sqrt(u.rho) * zg + Math.sqrt(1 - u.rho) * normal(rand)); out.set(id, x < pOf(id, skill) ? 1 : 0); }
    }
    return out;
  };
  const truthOf = (ids, w, skill) => ids.reduce((s, id) => s + w.get(id) * (ledger.clusters.some((cl) => cl.exclusive && cl.cases.includes(id)) ? 0.5 : pOf(id, skill)), 0) / ids.reduce((s, id) => s + w.get(id), 0);
  const estimate = (ids, w, y, grouped) => weightedInterval(ids.map((id) => { const cl = grouped ? ledger.clusters.find((c) => c.cases.includes(id)) : undefined; return { pass: y.get(id) ?? 0, judged: 1, weight: w.get(id) ?? 1, group: cl?.id }; }));

  // 研究 1：区间的诚实度（覆盖率）与分数差
  const coverRows = [];
  const diffRows = [];
  for (const [agent, ids] of activeByAgent) {
    const units = unitsOf(agent);
    const ws = Object.fromEntries(WEIGHTINGS.map((name) => [name, weightsOf(agent, name)]));
    for (const skill of SKILLS) {
      const rand = rng(SEED + agent.length * 7919 + Math.round(skill * 100));
      const acc = Object.fromEntries(WEIGHTINGS.map((name) => [name, { hit: 0, width: 0, rate: 0, n: 0 }]));
      const truth = Object.fromEntries(WEIGHTINGS.map((name) => [name, truthOf(ids, ws[name], skill)]));
      const deltas = [];
      for (let run = 0; run < RUNS; run += 1) {
        const y = draw(units, skill, rand);
        const rates = {};
        for (const name of WEIGHTINGS) {
          const e = estimate(ids, ws[name], y, name !== 'keep');
          const a = acc[name];
          a.n += 1; a.rate += e.rate; a.width += e.interval == null ? 0 : e.interval[1] - e.interval[0];
          if (e.interval != null && e.interval[0] <= truth[name] && truth[name] <= e.interval[1]) a.hit += 1;
          rates[name] = e.rate;
        }
        deltas.push(rates.keep - rates.even);
      }
      for (const name of WEIGHTINGS) coverRows.push({ agent, skill, name, coverage: acc[name].hit / acc[name].n, width: acc[name].width / acc[name].n, bias: acc[name].rate / acc[name].n - truth[name], truth: truth[name] });
      deltas.sort((a, b) => a - b);
      const q = (f) => deltas[Math.min(deltas.length - 1, Math.floor(f * deltas.length))];
      diffRows.push({ agent, skill, mean: deltas.reduce((s, v) => s + v, 0) / deltas.length, p10: q(0.1), p90: q(0.9), abs05: deltas.filter((v) => Math.abs(v) >= 0.05).length / deltas.length });
    }
  }

  // 研究 2：两个模型比较——胜负的符号、显著性判断在三种计分下变不变
  const cmpRows = [];
  for (const [agent, ids] of activeByAgent) {
    const units = unitsOf(agent);
    const ws = Object.fromEntries(WEIGHTINGS.map((name) => [name, weightsOf(agent, name)]));
    for (const [label, skillA, skillB] of SCENARIOS) {
      const rand = rng(SEED + agent.length * 104729 + Math.round(skillA * 1000) + Math.round(skillB * 7));
      const st = Object.fromEntries(WEIGHTINGS.map((name) => [name, { signFlip: 0, verdictChange: 0, aBetter: 0, bBetter: 0, n: 0 }]));
      for (let run = 0; run < CMP_RUNS; run += 1) {
        const ya = draw(units, skillA, rand);
        const yb = draw(units, skillB, rand);
        const verdict = {};
        for (const name of WEIGHTINGS) {
          const w = ws[name];
          const d = ids.reduce((s, id) => s + w.get(id) * ((ya.get(id) ?? 0) - (yb.get(id) ?? 0)), 0);
          let p;
          if (name === 'keep') {
            const bOnly = ids.filter((id) => (ya.get(id) ?? 0) === 1 && (yb.get(id) ?? 0) === 0).length;
            const cOnly = ids.filter((id) => (ya.get(id) ?? 0) === 0 && (yb.get(id) ?? 0) === 1).length;
            p = signTest(bOnly, cOnly);
          } else {
            let up = 0; let down = 0;
            for (const u of units) { const s = u.cases.reduce((t, id) => t + w.get(id) * ((ya.get(id) ?? 0) - (yb.get(id) ?? 0)), 0); if (s > 0) up += 1; else if (s < 0) down += 1; }
            p = signTest(up, down);
          }
          verdict[name] = { sign: Math.sign(d), verdict: p < 0.05 ? Math.sign(d) : 0 };
        }
        for (const name of WEIGHTINGS) {
          const s = st[name]; s.n += 1;
          if (verdict[name].sign !== verdict.keep.sign) s.signFlip += 1;
          if (verdict[name].verdict !== verdict.keep.verdict) s.verdictChange += 1;
          if (verdict[name].verdict > 0) s.aBetter += 1; else if (verdict[name].verdict < 0) s.bBetter += 1;
        }
      }
      for (const name of WEIGHTINGS) cmpRows.push({ agent, label, name, signFlip: st[name].signFlip / st[name].n, verdictChange: st[name].verdictChange / st[name].n, aBetter: st[name].aBetter / st[name].n, bBetter: st[name].bBetter / st[name].n });
    }
  }

  // ---- 写 markdown ----
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const num = (v, d = 3) => v.toFixed(d);
  const cell = (s) => String(s ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  const out = [];
  out.push(`# 题面近重复：配对台账与计分权重的离线量化（程序版本 ${ledger.programVersion}）`);
  out.push('');
  out.push(`> 由 \`node scripts/neardup-weights.mjs --write ${path.basename(target)}\` 生成，别手改——要改分类改 \`docs/v125-neardup.json\` 再重新生成。`);
  out.push(`> 数据是合成的（固定种子 ${SEED}），不是任何模型的实测结果；跨模型的实测比较留到 V1.28。`);
  out.push('');
  out.push(`## 一、配对台账`);
  out.push('');
  out.push(`- 对子 ${report.stats.nearDuplicates.length} 对（题面完全相同 ${report.stats.nearDuplicates.filter((p) => p.identical).length} · 相近 ${report.stats.nearDuplicates.filter((p) => !p.identical).length}），连成 ${components.length} 个簇，涉及 ${components.reduce((s, c) => s + c.length, 0)} 条用例；核对问题 ${problems.length} 处。`);
  out.push(`- 分类：${NEAR_DUP_COUNTS(ledger)}`);
  out.push(`- 口径：${cell(ledger.scope)}`);
  out.push('');
  out.push(`### 分类`);
  out.push('');
  for (const [k, v] of Object.entries(ledger.categories)) out.push(`- **${k}**：${v}`);
  out.push('');
  out.push(`### 簇与建议的计分权重`);
  out.push('');
  out.push(`| 簇 | agent | 用例 | 同涨同跌 | 计分 | 说明 |`);
  out.push(`| --- | --- | --- | --- | --- | --- |`);
  for (const cl of ledger.clusters) out.push(`| ${cl.id} | ${cl.agent} | ${cl.cases.map((id) => `\`${id}\``).join('<br>')} | ${cl.correlation}${cl.exclusive ? '（期望互斥）' : ''} | ${cl.weighting} | ${cell(cl.note)} |`);
  out.push('');
  out.push(`### 逐对`);
  out.push('');
  out.push(`| 对子 | 分类 | 簇 | 世界相同 | 参考轨迹相同 | 新增覆盖价值 |`);
  out.push(`| --- | --- | --- | --- | --- | --- | --- |`);
  for (const e of ledger.pairs) out.push(`| \`${e.a}\`<br>\`${e.b}\` | ${e.category}${e.kind ? ` / ${e.kind}` : ''} | ${e.cluster} | ${e.sameWorld ? '是' : '否'} | ${e.sameReference ? '是' : '否'} | ${cell(e.addedValue)}${e.note ? `<br>**处置：**${cell(e.note)}` : ''} |`);
  out.push('');
  out.push(`### 转出的回归任务`);
  out.push('');
  for (const f of ledger.followUps) out.push(`- **${f.id}**：${f.title}`);
  out.push('');
  out.push(`## 二、分母：按题、按维度的用例数与合计权重`);
  out.push('');
  out.push(`合计权重 = 台账建议的计分下每个 agent 实际有几道互不相干的题（同簇合计一道）。`);
  out.push('');
  out.push(`| agent | 用例数 | 其中在簇里 | 合计权重 | 各维度：用例数 → 合计权重 |`);
  out.push(`| --- | ---: | ---: | ---: | --- |`);
  for (const r of denominatorRows) out.push(`| ${r.agent} | ${r.cases} | ${r.inClusters} | ${num(r.weight, 2)} | ${r.dims.map(([d, n, s]) => `${d} ${n}→${num(s, 2)}`).join(' · ')} |`);
  out.push('');
  out.push(`## 三、离线量化：三种计分对照`);
  out.push('');
  out.push(`- **keep**（现状）：每条用例算一道题，区间按用例数算。`);
  out.push(`- **even**（台账建议）：同簇合计一道题（各 1/n），区间以簇为单位算（\`weightedInterval\`：Wilson 有效样本量、簇稳健区间、用例级 Wilson 三者取最宽）。`);
  out.push(`- **half**：同簇各算半道题。`);
  out.push('');
  out.push(`合成数据：每条用例的通过概率 = 模型水平（${SKILLS.join(' / ')}）+ 难度微调（容易 +0.10 / 中等 0 / 难 −0.15，截到 2%–98%）；簇内结果同涨同跌（high 相关 ${RHO.high}、mid ${RHO.mid}）；期望互斥的簇（ND-04）过这条就不过那条（各 50%）。每个格子 ${RUNS} 次运行。`);
  out.push('');
  out.push(`### 3.1 区间盖住真值的比例（应接近 95%）与平均宽度`);
  out.push('');
  out.push(`| agent | 模型水平 | keep 覆盖率 | keep 宽度 | even 覆盖率 | even 宽度 | half 覆盖率 | half 宽度 |`);
  out.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const r of coverRows.filter((x) => x.name === 'keep')) {
    const even = coverRows.find((x) => x.agent === r.agent && x.skill === r.skill && x.name === 'even');
    const half = coverRows.find((x) => x.agent === r.agent && x.skill === r.skill && x.name === 'half');
    out.push(`| ${r.agent} | ${r.skill} | ${pct(r.coverage)} | ${num(r.width)} | ${pct(even.coverage)} | ${num(even.width)} | ${pct(half.coverage)} | ${num(half.width)} |`);
  }
  out.push('');
  out.push(`### 3.2 分数的中心：keep 与 even 的分数差（keep − even）`);
  out.push('');
  out.push(`分数差来自簇内各条用例的结果不一致（同涨同跌程度没那么高、或模型只在某一方面使坏）。差得越多，说明按题等权把这一簇的某一方面数了好几遍。`);
  out.push('');
  out.push(`| agent | 模型水平 | 均值 | 10% 分位 | 90% 分位 | \\|差\\| ≥ 5 个百分点的运行占比 |`);
  out.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
  for (const r of diffRows) out.push(`| ${r.agent} | ${r.skill} | ${num(r.mean)} | ${num(r.p10)} | ${num(r.p90)} | ${pct(r.abs05)} |`);
  out.push('');
  out.push(`### 3.3 两个模型比较：胜负结论变不变`);
  out.push('');
  out.push(`每个格子 ${CMP_RUNS} 次运行，每次独立造两个模型。keep 用按题的符号检验（现状的配对比较），even / half 以簇为单位做符号检验。`);
  out.push(`「符号翻转」= 加权分数差的正负号与 keep 不同；「判定改变」= 显著性结论（A 显著更好 / B 显著更好 / 不分胜负）与 keep 不同。`);
  out.push('');
  out.push(`| agent | 情形 | 计分 | A 显著更好 | B 显著更好 | 符号翻转 | 判定改变 |`);
  out.push(`| --- | --- | --- | ---: | ---: | ---: | ---: |`);
  for (const r of cmpRows) out.push(`| ${r.agent} | ${r.label} | ${r.name} | ${pct(r.aBetter)} | ${pct(r.bBetter)} | ${pct(r.signFlip)} | ${pct(r.verdictChange)} |`);
  out.push('');
  fs.writeFileSync(path.resolve(ROOT, target), `${out.join('\n')}\n`, 'utf8');
  for (const p of problems) console.log(`✗ ${p}`);
  console.log(`已写 ${target}（对子 ${ledger.pairs.length} · 簇 ${ledger.clusters.length} · 问题 ${problems.length} 处）`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}

function NEAR_DUP_COUNTS(led) {
  const counts = {};
  for (const e of led.pairs) counts[e.category] = (counts[e.category] ?? 0) + 1;
  return Object.entries(led.categories).map(([k]) => `${k} ${counts[k] ?? 0}`).join(' · ');
}
