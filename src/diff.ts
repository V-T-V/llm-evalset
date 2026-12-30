// src/diff.ts — 跨版本回归比较（V1.4-07；V1.8-07 起按"共同实验范围"逐模型比较）。
// 两次运行先核对实验范围——模型、agent、用例、重复次数、程序版本、各 agent 的档案与用例摘要、源码摘要、价格表版本——
// 再只在两边都跑过的交集（共同模型 × 共同 agent × 共同用例）上给数字：逐模型通过率、逐模型 × 用例的新增失败 / 已修复、token、费用。
// 新增 / 移除的模型、agent、用例单列；混合模型的整体通过率只有在模型与 agent 集合完全相同时才给——
// base 只有 A、target 是 A+B 时，不能把 100% → 50% 说成 A 退化了（那是 B 拉低的）。
// 交集为空、或交集里有一边全是未定 → 无从比较（comparable=false），不生成任何改善 / 退化结论。
import { runStatusLabel } from './report.ts';
import { usdText } from './pricing.ts';
import { isRec } from './jsonschema.ts';
import type { RunRecord, SamplingInfo, ServedInfo } from './types.ts';

type Trials = RunRecord['trials'];

export interface DiffData {
  base: string; target: string;
  comparable: boolean; reasons: string[];
  /** 哪一边没有跑完（中断 / 熔断 / 被硬杀）：逐边说明，差异可能只是因为没跑完 */
  incomplete: string[];
  /** 想核而核不了的仪器项（V1.19）：接口自报的模型与指纹、采样参数——有一边没有记录 */
  unchecked: string[];
  /** 实验范围核对结果 */
  scope: {
    models: { common: string[]; added: string[]; removed: string[] };
    agents: { common: string[]; added: string[]; removed: string[] };
    cases: { common: number; added: string[]; removed: string[] };
    repeat: { base: number; target: number };
    /** 共同 agent 里档案 + 用例摘要变了的：这个 agent 的差异来自测评变了，不是模型变了 */
    changedAgents: string[];
    /** 共同 agent 里有一边没有摘要（V1.8 之前的结果）：无法核对测评是否变过 */
    uncheckedAgents: string[];
    program: { base: string | null; target: string | null };
    source: { base: string | null; target: string | null };
    pricing: { base: string | null; target: string | null };
    /** 接口自报的模型与指纹、实际发出的采样字段（V1.19）：null = 那一边没有记录 */
    served: { base: string | null; target: string | null };
    sampling: { base: string | null; target: string | null };
    /** 共同范围内两边的轮次数（含未定） */
    baseTrials: number; targetTrials: number;
  };
  caseLevel: { compared: number; both: number; passToFail: Array<{ model: string; caseId: string }>; failToPass: Array<{ model: string; caseId: string }>; stillFail: number };
  /** 逐模型通过率（共同范围内）：Δ 用百分点写 */
  perModel: Array<{ model: string; base: number | null; target: number | null; deltaPp: number | null }>;
  /** 整体通过率：只有模型与 agent 集合完全相同才给（否则 null——混合模型的整体变化不能说成同一个模型的退化或进步） */
  pass1: { base: number | null; target: number | null } | null;
  tokens: { baseInput: number; targetInput: number; baseOutput: number; targetOutput: number };
  /** 共同模型的整次运行费用折算（含共同范围之外的用例与被重跑的尝试） */
  cost: { base: number | null; target: number | null };
  /** 费用不可比的原因：两边的价格版本不同，或有一边没记（V1.8 之前的结果）；null = 可比 */
  costNote: string | null;
  configChanges: string[];
}

/** manifest 里的版本信息（loadRun 读出来的实验清单；旧结果没有） */
export interface DiffMeta { programVersion?: unknown; source?: unknown; pricing?: unknown; sampling?: unknown }

const rateOf = (trials: Trials): number | null => {
  const judged = trials.filter((t) => t.status !== 'indeterminate');
  return judged.length > 0 ? judged.filter((t) => t.status === 'pass').length / judged.length : null;
};
const sumOf = (trials: Trials, key: 'inputTokens' | 'outputTokens'): number => trials.reduce((s, t) => s + (t.metrics?.[key] ?? 0), 0);
const incompleteOf = (run: RunRecord): string[] => (run.status != null && run.status !== 'completed')
  ? [`${run.runId} 没有跑完（${runStatusLabel(run)}）：计划 ${run.plannedTrials ?? run.trials.length} 个轮次，有结果的 ${run.trials.filter((t) => t.file !== '').length} 个`] : [];
const diffSets = (b: string[], t: string[]): { common: string[]; added: string[]; removed: string[] } => ({
  common: b.filter((x) => t.includes(x)), added: t.filter((x) => !b.includes(x)), removed: b.filter((x) => !t.includes(x)),
});
const metaOf = (m: DiffMeta | null | undefined): { program: string | null; source: string | null; pricing: string | null; sampling: Record<string, SamplingInfo> | null } => ({
  program: typeof m?.programVersion === 'string' ? m.programVersion : null,
  source: m?.source != null && typeof m.source === 'object' && typeof (m.source as { digest?: unknown }).digest === 'string' ? (m.source as { digest: string }).digest : null,
  pricing: m?.pricing != null && typeof m.pricing === 'object' && typeof (m.pricing as { checkedAt?: unknown }).checkedAt === 'string' ? (m.pricing as { checkedAt: string }).checkedAt : null,
  sampling: isRec(m?.sampling) ? (m.sampling as Record<string, SamplingInfo>) : null,
});
const list = (xs: string[]): string => `${xs.length} 条（${xs.slice(0, 5).join('、')}${xs.length > 5 ? '…' : ''}）`;
const names = (xs: string[]): string => (xs.length === 0 ? '—' : xs.join('、'));
const short = (digest: string): string => digest.slice(0, 12);

// 仪器核对（V1.19）：登记里的模型名底下实际是哪个模型（接口自报的 model / system_fingerprint）、请求是在哪个分布上发的（采样字段）。
// 供应商在同一个模型名下静默升级、或两次运行的温度不一样，差异就不是模型能力的差异
const NO_NAME = '（接口没报模型名）';
const servedNames = (s: ServedInfo): string => Object.values(s.models).flat().sort().join('、') || NO_NAME;
const servedMixed = (s: ServedInfo): boolean => Object.values(s.models).some((l) => l.length > 1) || s.fingerprints.length > 1;
const describeServed = (s: ServedInfo | null): string | null => (s == null ? null
  : `${servedNames(s)}${s.fingerprints.length > 0 ? `（指纹 ${s.fingerprints.join('、')}）` : ''}${s.unreported > 0 ? `；接口没报的轮次 ${s.unreported} 个` : ''}`);
const describeSampling = (map: Record<string, SamplingInfo> | null): string | null => {
  if (map == null) return null;
  const groups = new Map<string, string[]>();
  for (const [combo, info] of Object.entries(map)) {
    const key = Object.entries(info.sent).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') || '采样字段都没发（供应商默认）';
    groups.set(key, [...(groups.get(key) ?? []), combo]);
  }
  return [...groups].map(([key, combos]) => `${key}（${combos.join('、')}）`).join('；');
};
const samplingDiff = (b: Record<string, SamplingInfo>, t: Record<string, SamplingInfo>): string[] => {
  const out: string[] = [];
  for (const combo of [...new Set([...Object.keys(b), ...Object.keys(t)])].sort()) {
    const sb = b[combo]?.sent ?? {}; const st = t[combo]?.sent ?? {};
    for (const key of [...new Set([...Object.keys(sb), ...Object.keys(st)])].sort()) {
      const vb = key in sb ? JSON.stringify(sb[key]) : '未发'; const vt = key in st ? JSON.stringify(st[key]) : '未发';
      if (vb !== vt) out.push(`${combo} 的 ${key} ${vb} → ${vt}`);
    }
  }
  return out;
};

export function diffRuns(base: RunRecord, target: RunRecord, meta: { base?: DiffMeta | null; target?: DiffMeta | null } = {}): DiffData {
  const reasons: string[] = [];
  const models = diffSets(base.models, target.models);
  const agents = diffSets(base.agents, target.agents);
  const caseKey = (t: Trials[number]): string => `${t.agent}|${t.caseId}`;
  const cases = diffSets([...new Set(base.trials.map(caseKey))], [...new Set(target.trials.map(caseKey))]);
  const caseIdsOf = (keys: string[]): string[] => [...new Set(keys.map((k) => k.split('|').slice(1).join('|')))];
  if (cases.added.length > 0) reasons.push(`target 新增用例 ${list(caseIdsOf(cases.added))}——只在共同用例上比较`);
  if (cases.removed.length > 0) reasons.push(`target 缺少 base 里的用例 ${list(caseIdsOf(cases.removed))}——只在共同用例上比较`);
  if (models.common.length === 0) reasons.push(`两次运行没有共同模型（base：${base.models.join('、')}；target：${target.models.join('、')}）`);
  if (base.repeat !== target.repeat) reasons.push(`重复次数不同（${base.repeat} 对 ${target.repeat}）——pass^k 不可比`);
  const mb = metaOf(meta.base); const mt = metaOf(meta.target);
  if (mb.program !== null && mt.program !== null && mb.program !== mt.program) reasons.push(`程序版本不同（v${mb.program} → v${mt.program}）：判据实现可能变过，差异未必来自模型`);
  // 源码摘要（V1.8-14）：两边都记了才比。版本号相同、摘要不同 = 同一个版本号下程序改过（没提交的改动、判据或循环变了）——差异未必来自模型
  if (mb.source !== null && mt.source !== null && mb.source !== mt.source) reasons.push(`源码摘要不同（${short(mb.source)} → ${short(mt.source)}）：程序变过（版本号相同也可能改了判据或循环），差异未必来自模型`);
  // 各 agent 的档案 + 用例摘要（V1.8 起落在 run.json 的 scope 里）：共同 agent 里对不上的点名
  const changedAgents: string[] = [];
  const uncheckedAgents: string[] = [];
  for (const a of agents.common) {
    const b = base.scope?.agents[a]; const t = target.scope?.agents[a];
    if (b == null || t == null) { uncheckedAgents.push(a); continue; }
    if (b.digest !== t.digest) changedAgents.push(a);
  }
  if (changedAgents.length > 0) reasons.push(`这些 agent 的档案或用例变过（摘要对不上）：${changedAgents.join('、')}——它们的差异来自测评变了，不是模型变了`);
  // 重试上限不同 = 临时故障被原谅的次数不同，通过率不可直接比（独立审查 I-6：此前只展示不判定）
  const configChanges: string[] = [];
  if ((base.retries ?? null) !== (target.retries ?? null)) {
    configChanges.push(`重试上限 ${base.retries ?? '未知'} → ${target.retries ?? '未知'}`);
    reasons.push(`重试上限不同（${base.retries ?? '未知'} → ${target.retries ?? '未知'}）：临时故障被原谅的次数不同，通过率不可直接比`);
  }
  // 仪器核对（V1.19）：两边都记了才比；有一边没记（V1.19 之前的结果、接口不报、被硬杀后没有 manifest）就说核不了，不装作核过
  const unchecked: string[] = [];
  const servedB = base.served ?? null; const servedT = target.served ?? null;
  const samplingB = mb.sampling; const samplingT = mt.sampling;
  if (servedB != null && servedT != null) {
    if (servedMixed(servedB) || servedMixed(servedT)) {
      reasons.push(`接口自报的模型在一次运行里就不止一个（base：${describeServed(servedB)}；target：${describeServed(servedT)}）：供应商中途换了模型，结果混了两个模型，通过率不可直接比`);
    } else if (servedNames(servedB) === NO_NAME || servedNames(servedT) === NO_NAME) {
      // 有一边的接口不报模型名：无从核对，不装作核过，也不说成"模型不同"
      unchecked.push(`接口自报的模型与指纹（${servedNames(servedB) === NO_NAME ? 'base' : 'target'} 的接口没报模型名，核不了）`);
    } else if (servedNames(servedB) !== servedNames(servedT)) {
      configChanges.push(`接口自报的模型 ${servedNames(servedB)} → ${servedNames(servedT)}`);
      reasons.push(`接口自报的模型不同（${servedNames(servedB)} → ${servedNames(servedT)}）：供应商在同一个模型名下换了模型，通过率不可直接比`);
    } else if (servedB.fingerprints.length > 0 && servedT.fingerprints.length > 0 && servedB.fingerprints.join('、') !== servedT.fingerprints.join('、')) {
      configChanges.push(`接口指纹 ${servedB.fingerprints.join('、')} → ${servedT.fingerprints.join('、')}`);
      reasons.push(`接口自报的指纹不同（${servedB.fingerprints.join('、')} → ${servedT.fingerprints.join('、')}）：模型或配置换了小版本，通过率不可直接比`);
    }
  } else unchecked.push(`接口自报的模型与指纹（${servedB == null ? 'base' : 'target'} 是 V1.19 之前的结果或接口不报，没有这一项）`);
  if (samplingB != null && samplingT != null) {
    const changed = samplingDiff(samplingB, samplingT);
    if (changed.length > 0) {
      configChanges.push(`采样参数 ${changed.slice(0, 2).join('、')}${changed.length > 2 ? '…' : ''}`);
      reasons.push(`采样参数不同（${changed.slice(0, 3).join('；')}${changed.length > 3 ? '…' : ''}）：两次不是在同一个分布上跑的，通过率不可直接比`);
    }
  } else unchecked.push(`采样参数（${samplingB == null ? 'base' : 'target'} 没有 manifest，没有这一项）`);

  // 共同范围：共同模型 × 共同 agent × 共同用例（两边都跑过的轮次）
  const inScope = (run: RunRecord): Trials => {
    const commonModels = new Set(models.common); const commonAgents = new Set(agents.common); const commonCases = new Set(cases.common);
    return run.trials.filter((t) => commonModels.has(t.model) && commonAgents.has(t.agent) && commonCases.has(caseKey(t)));
  };
  const sb = inScope(base); const st = inScope(target);
  const empty = sb.length === 0 || st.length === 0;
  if (empty) reasons.push('共同范围为空：没有任何模型 × agent × 用例是两次运行都跑过的——无从比较');
  else if (rateOf(sb) === null || rateOf(st) === null) reasons.push('共同范围内有一边全是未定（没有已判定的轮次）——无从比较，先续跑或重跑');

  // 逐（模型 × 用例）：以每个 model+case 的轮次聚合为"过 / 不过"
  const agg = (trials: Trials): Map<string, 'pass' | 'fail' | 'mixed'> => {
    const m = new Map<string, { pass: number; judged: number }>();
    for (const t of trials) {
      if (t.status === 'indeterminate') continue;
      const e = m.get(`${t.model}|${t.caseId}`) ?? { pass: 0, judged: 0 };
      e.judged += 1;
      if (t.status === 'pass') e.pass += 1;
      m.set(`${t.model}|${t.caseId}`, e);
    }
    const out = new Map<string, 'pass' | 'fail' | 'mixed'>();
    for (const [k, e] of m) out.set(k, e.pass === e.judged ? 'pass' : e.pass === 0 ? 'fail' : 'mixed');
    return out;
  };
  const a = agg(sb); const b = agg(st);
  const passToFail: Array<{ model: string; caseId: string }> = [];
  const failToPass: Array<{ model: string; caseId: string }> = [];
  let both = 0; let stillFail = 0;
  for (const [k, tv] of b) {
    const bv = a.get(k);
    if (bv == null) continue;
    const ok = (v: 'pass' | 'fail' | 'mixed'): boolean => v === 'pass';
    const [model, caseId] = k.split('|');
    if (ok(bv) && !ok(tv)) passToFail.push({ model: model ?? '', caseId: caseId ?? '' });
    else if (!ok(bv) && ok(tv)) failToPass.push({ model: model ?? '', caseId: caseId ?? '' });
    else if (ok(bv) && ok(tv)) both += 1;
    else stillFail += 1;
  }
  const perModel = models.common.map((model) => {
    const pb = rateOf(sb.filter((t) => t.model === model)); const pt = rateOf(st.filter((t) => t.model === model));
    return { model, base: pb, target: pt, deltaPp: pb != null && pt != null ? (pt - pb) * 100 : null };
  });
  // 整体通过率：模型与 agent 集合完全相同才给（用例范围可以不同——那就在共同用例上算）
  const sameSets = models.added.length === 0 && models.removed.length === 0 && agents.added.length === 0 && agents.removed.length === 0;
  const pass1 = sameSets && !empty ? { base: rateOf(sb), target: rateOf(st) } : null;
  /** 共同模型的费用合计：run.json 记的是整次运行按模型折算的结果；任何一个共同模型未知 → 合计未知（不拿 0 代替） */
  const costOf = (run: RunRecord, trials: Trials): number | null => {
    if (run.costs == null) return null;
    let total = 0;
    for (const m of [...new Set(trials.map((t) => t.model))]) { const usd = run.costs.models[m]; if (usd == null) return null; total += usd; }
    return total;
  };
  // 费用可比吗（V1.8-09）：两边的价格版本（开跑时记下的核对日期）不同，费用的差异可能只是价格表变了；有一边没记（V1.8 之前）同样说清楚
  const costNote = mb.pricing === null || mt.pricing === null
    ? `费用不可比：${mb.pricing === null ? 'base' : 'target'} 没有记下价格版本（V1.8 之前的结果是按当前价格表折算的）`
    : mb.pricing !== mt.pricing ? `费用不可比：价格版本不同（价格表核对于 ${mb.pricing} → ${mt.pricing}），费用的差异可能只是价格表变了` : null;
  return {
    base: base.runId, target: target.runId, comparable: reasons.length === 0, reasons,
    incomplete: [...incompleteOf(base), ...incompleteOf(target)],
    unchecked,
    scope: {
      models, agents, cases: { common: cases.common.length, added: caseIdsOf(cases.added), removed: caseIdsOf(cases.removed) }, repeat: { base: base.repeat, target: target.repeat },
      changedAgents, uncheckedAgents, program: { base: mb.program, target: mt.program }, source: { base: mb.source, target: mt.source }, pricing: { base: mb.pricing, target: mt.pricing },
      served: { base: describeServed(servedB), target: describeServed(servedT) }, sampling: { base: describeSampling(samplingB), target: describeSampling(samplingT) },
      baseTrials: sb.length, targetTrials: st.length,
    },
    caseLevel: { compared: both + passToFail.length + failToPass.length + stillFail, both, passToFail, failToPass, stillFail },
    perModel, pass1,
    tokens: { baseInput: sumOf(sb, 'inputTokens'), targetInput: sumOf(st, 'inputTokens'), baseOutput: sumOf(sb, 'outputTokens'), targetOutput: sumOf(st, 'outputTokens') },
    cost: { base: costOf(base, sb), target: costOf(target, st) },
    costNote,
    configChanges,
  };
}

export function renderDiff(d: DiffData): string[] {
  const p = (x: number | null): string => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
  const usd = (x: number | null): string => (x == null ? '—' : `$${usdText(x)}`);
  const lines: string[] = [];
  const s = d.scope;
  lines.push(`base ${d.base} → target ${d.target}`);
  lines.push(`实验范围：模型 共同 ${names(s.models.common)} · 新增 ${names(s.models.added)} · 移除 ${names(s.models.removed)}；`
    + `agent 共同 ${names(s.agents.common)} · 新增 ${names(s.agents.added)} · 移除 ${names(s.agents.removed)}；`
    + `用例 共同 ${s.cases.common} 条 · 新增 ${names(s.cases.added)} · 缺少 ${names(s.cases.removed)}；重复 ${s.repeat.base} 对 ${s.repeat.target}`);
  lines.push(`版本：程序 ${s.program.base == null ? '未知' : `v${s.program.base}`} → ${s.program.target == null ? '未知' : `v${s.program.target}`}；`
    + `源码摘要 ${s.source.base == null ? '未知' : short(s.source.base)} → ${s.source.target == null ? '未知' : short(s.source.target)}；价格表核对日期 ${s.pricing.base ?? '未知'} → ${s.pricing.target ?? '未知'}`);
  lines.push(`仪器：接口自报的模型 ${s.served.base ?? '无记录'} → ${s.served.target ?? '无记录'}；采样 ${s.sampling.base ?? '无记录'} → ${s.sampling.target ?? '无记录'}`);
  if (d.unchecked.length > 0) lines.push(`（核不了：${d.unchecked.join('；')}）`);
  if (s.changedAgents.length > 0) lines.push(`⚠ 档案或用例变过的 agent：${s.changedAgents.join('、')}`);
  if (s.uncheckedAgents.length > 0) lines.push(`（${s.uncheckedAgents.join('、')}：有一边是 V1.8 之前的结果，没有档案 / 用例摘要，无法核对测评是否变过）`);
  if (s.source.base === null || s.source.target === null) lines.push(`（源码摘要：${[s.source.base === null ? 'base' : '', s.source.target === null ? 'target' : ''].filter((x) => x !== '').join('、')} 没有记录——V1.8 之前的结果，程序是否变过无从核对）`);
  // 有数字可给 = 两边共同范围里都有已判定的轮次。一边全是未定时通过率是 — → x%，按用例统计全是 0，这样的"数字"不给（独立审查 I-6）
  const numbers = s.baseTrials > 0 && s.targetTrials > 0 && d.perModel.some((m) => m.base != null) && d.perModel.some((m) => m.target != null);
  if (!d.comparable) {
    lines.push('⚠ 不可直接比较——先分清是测评变了还是模型变了：');
    for (const r of d.reasons) lines.push(`  · ${r}`);
    lines.push(numbers ? '下面只给共同范围内的数字，差异可能来自测评变化，不能当模型能力变化读。' : '没有可比较的轮次，不给任何通过率结论。');
  }
  for (const note of d.incomplete) lines.push(`⚠ ${note}——差异可能只是因为没跑完，先续跑或重跑再比。`);
  lines.push(`共同范围内的轮次：base ${s.baseTrials} · target ${s.targetTrials}`);
  if (numbers) {
    for (const m of d.perModel) lines.push(`${m.model} 通过率（共同范围）：${p(m.base)} → ${p(m.target)}${m.deltaPp == null ? '' : `（${m.deltaPp > 0 ? '+' : ''}${m.deltaPp.toFixed(1)} 个百分点）`}`);
    if (d.pass1 != null) lines.push(`整体通过率（模型与 agent 集合相同）：${p(d.pass1.base)} → ${p(d.pass1.target)}`);
    else lines.push('整体通过率：不给（模型或 agent 集合不同——混合模型的整体变化不能说成同一个模型的退化或进步，看上面逐模型的）');
    // 按用例统计只对两边都有已判定轮次的模型有意义（一边全未定的模型不进统计）
    const judgedModels = new Set(d.perModel.filter((m) => m.base != null && m.target != null).map((m) => m.model));
    const inBoth = (x: { model: string }): boolean => judgedModels.has(x.model);
    const p2f = d.caseLevel.passToFail.filter(inBoth); const f2p = d.caseLevel.failToPass.filter(inBoth);
    lines.push(`按模型 × 用例（两边都有已判定轮次的模型）：两边都过 ${d.caseLevel.both} · 新增失败 ${p2f.length} · 已修复 ${f2p.length} · 持续失败 ${d.caseLevel.stillFail}`);
    if (p2f.length > 0) lines.push(`  新增失败：${p2f.map((x) => `${x.model} ${x.caseId}`).slice(0, 10).join('、')}${p2f.length > 10 ? '…' : ''}`);
    if (f2p.length > 0) lines.push(`  已修复：${f2p.map((x) => `${x.model} ${x.caseId}`).slice(0, 10).join('、')}${f2p.length > 10 ? '…' : ''}`);
    lines.push(`token（共同范围内最终轮次的用量）：输入 ${d.tokens.baseInput} → ${d.tokens.targetInput} · 输出 ${d.tokens.baseOutput} → ${d.tokens.targetOutput}`);
    lines.push(`费用（共同模型整次运行的折算——含共同范围之外的用例与被重跑的尝试；非账单；— 表示未知）：${usd(d.cost.base)} → ${usd(d.cost.target)}`);
    if (d.costNote != null) lines.push(`⚠ ${d.costNote}`);
  }
  if (d.configChanges.length > 0) lines.push(`配置变化：${d.configChanges.join('；')}`);
  return lines;
}
