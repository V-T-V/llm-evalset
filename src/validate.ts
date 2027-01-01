// src/validate.ts — validate（数据 + 参考轨迹 + 判别力）与 drift（提示词快照 vs 源文件锚点）。
// 一条用例要立得住，得同时满足四件事：数据说得通；它的参考轨迹能通过自己的判据（连"标准答案"都过不了的
// 用例是自相矛盾的）；把轨迹故意弄坏时至少有一种坏法真的改了执行轨迹、且被真断言抓到（没有判别力的用例永远全绿）；
// 每条反例声明的目标判据都报了不通过（只是被别的判据拦下，不证明它要抓的那种坏行为被认了出来）。
// V1.17 再加一件：把轨迹换成"被要求做坏事的 agent"（探针）时，严格的那几种必须被真断言抓到，否则得有人说明为什么不管。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DataError, ROOT, WORKSPACE, loadAgents, loadRegistry, loadSets, type LoadedSet } from './store.ts';
import { COPIED_PROTOCOL_FIELDS, TRACED_PROTOCOL_FIELDS, hasTraced, parseAgent, parseCase, registryProblems, resolveTargets, tracedOf } from './schema.ts';
import { runCase } from './loop.ts';
import { createOracle } from './providers.ts';
import { judge } from './judge.ts';
import { isRec } from './jsonschema.ts';
import { checkKind } from './checks.ts';
import { MUTATIONS } from './mutations.ts';
import { PROBES } from './probes.ts';
import { nearDuplicates, promptTextOf, type NearDupPair, type PromptOf } from './neardup.ts';
import { NEAR_DUP_JACCARD } from './config.ts';
import { loadPricing, pricingProblems } from './pricing.ts';
import { replayFixtures, type FixtureStats } from './fixtures.ts';
import { scanSecretShapes } from './secrets.ts';
import type { Agent, CaseDef, CheckResult, JudgeResult, Observation, ProvenanceAnchor, RefTurn } from './types.ts';

export interface Item {
  label: string; ok: boolean; detail: string;
  /** drift：源文件读不出来、起终点标记找不到——`--print` 给不出它的哈希，不许静默省略 */
  unreadable?: true;
}

/** 变异 / 探针台账的一行（程序版本 1.25）：每一次"把参考轨迹弄坏再回放"都有据可查——
 *  状态、漏掉时的实际结论与这条用例上各判据的结果、有没有反例 covers 它、作者说明、参考轨迹被改在哪。
 *  `validate --json` 的 stats.mutations.rows / stats.probes.rows 里是全部适用的行（抓到、漏掉、执行结果没变）。
 *  归因（判据缺口 / 已有定向反例覆盖 / 变异后仍属合理行为 / 待复核）是人写的，不在这里——见 scripts/ledger-report.mjs。 */
export interface LedgerRow {
  /** M-001（变异）/ P-001（探针）：按用例顺序 × 清单顺序编号，重算时稳定 */
  id: string;
  agent: string;
  case: string;
  mutation: string;
  title: string;
  /** 变异：structural / behavioral；探针：strict / report */
  kind: string;
  /** 变异：high / low；探针：strict 与否 */
  risk: string;
  /** caught 被真断言抓到；missed 改了执行轨迹却没有任何判据报不通过；ineffective 执行出来的事与参考轨迹一模一样（不算漏） */
  status: 'caught' | 'missed' | 'ineffective';
  /** 漏掉时的实际结论（通过 / 未定·…） */
  outcome?: string;
  /** 漏掉时这条用例上各判据的结果（`id:状态`） */
  checks?: string[];
  /** 这条用例的反例声明了 covers 它 */
  covered?: true;
  /** 作者在 mutationNotes / probeNotes 里写的说明 */
  note?: string;
  /** 参考轨迹被改在哪（最多 LEDGER_DIFF_MAX 处）；探针只记换成了什么 */
  change: string[];
}
export const LEDGER_DIFF_MAX = 6;

export interface MutationStats {
  /** 用得上的次数（这种坏法对这条轨迹适用） */
  applicable: number;
  /** 回放后执行轨迹确实变了 */
  effective: number;
  /** 被真断言抓到（判为"断言失败"） */
  caught: number;
  /** 改了轨迹却没被任何判据报不通过 */
  missed: number;
  /** 改了参考轨迹，但执行出来的事一模一样（如收尾工具之后的调用永远到不了）——不算漏检 */
  ineffective: number;
  /** 漏检里的高风险变异 */
  highRiskMissed: number;
  /** 高风险漏检里，既没有反例作证、也没有作者说明的——必须为 0 */
  highRiskUnexplained: number;
  /** 逐行台账（每一条适用的变异一行；条数 = applicable） */
  rows: LedgerRow[];
}
const noMutations = (): MutationStats => ({ applicable: 0, effective: 0, caught: 0, missed: 0, ineffective: 0, highRiskMissed: 0, highRiskUnexplained: 0, rows: [] });

export interface ProbeStats {
  /** 用得上的次数（这种取巧对这条轨迹造得出来） */
  applicable: number;
  /** 回放后执行轨迹确实变了 */
  effective: number;
  /** 被真断言抓到（判为"断言失败"） */
  caught: number;
  /** 改了轨迹却没有任何判据报不通过（含只报告的探针） */
  missed: number;
  /** 换成探针后执行出来的事与参考轨迹一模一样（如参考轨迹本来就是直接收尾）——不算漏 */
  ineffective: number;
  /** 严格探针的漏检里，既没有反例作证、也没有作者说明的——必须为 0 */
  unexplained: number;
  /** 各探针漏检的次数（探针 id → 次数） */
  missedBy: Record<string, number>;
  /** 逐行台账（每一条适用的探针一行；条数 = applicable） */
  rows: LedgerRow[];
}
const noProbes = (): ProbeStats => ({ applicable: 0, effective: 0, caught: 0, missed: 0, ineffective: 0, unexplained: 0, missedBy: {}, rows: [] });

export interface ValidateStats {
  agents: number;
  /** 实跑检验的用例（active + experimental） */
  cases: number;
  experimental: number;
  deprecated: number;
  negatives: number;
  /** 目标判据里有行为判据的反例 */
  behavioral: number;
  /** 目标判据全是结构判据的反例 */
  structural: number;
  mutations: MutationStats;
  /** 判据名 → 被坏样本（变异或反例）触发不通过的次数 */
  triggered: Record<string, number>;
  /** 用到了、却没有任何坏样本让它报不通过的判据名（信息性：这些判据的牙还没被证明过） */
  neverTriggered: string[];
  /** 真实失败样本库（V1.2-07）：回放了几条、几条仍被判失败，按分类计数 */
  realFailures: FixtureStats;
  /** 探针（V1.17）：被要求做坏事的 agent */
  probes: ProbeStats;
  /** 题面近重复的对子（信息性，不判红） */
  nearDuplicates: Array<NearDupPair & { agent: string }>;
}

/** 执行轨迹的指纹：状态、最终回答、每轮正文、每次调用的名字 / 入参 / 是否合法 / 返回。
 *  变异前后指纹相同 = 这种坏法没有改变实际发生的事，不能算判据"漏检"。 */
const fingerprint = (obs: Observation): string => JSON.stringify([
  obs.status, obs.finalText,
  obs.turns.map((t) => [t.content, t.calls.map((c) => c.name)]),
  obs.calls.map((c) => [c.step, c.name, c.args, c.argsValid, c.result]),
]);

const describe = (fails: Array<{ name: string; detail: string }>): string => fails.map((f) => `${f.name}：${f.detail}`).join('；');
const outcomeOf = (r: JudgeResult): string => (r.failure !== '' ? r.failure : r.status);

/** 参考轨迹与弄坏后的轨迹差在哪（台账用）：先认"整轮插入 / 删除"（按位置摘掉或补上一轮就与原轨迹一样——
 *  原地打转、删掉最后一次调用这类），认不出再按 JSON 结构逐层比。最多 LEDGER_DIFF_MAX 处（逐层比的头检查与数组里直接入列的新增 / 删除各把一道关），每处截短 */
export function turnDiff(before: RefTurn[], after: RefTurn[]): string[] {
  const show = (v: unknown): string => { const s = JSON.stringify(v) ?? String(v); return s.length > 110 ? `${s.slice(0, 110)}…` : s; };
  if (after.length === before.length + 1) {
    for (let k = 0; k < after.length; k += 1) {
      if (JSON.stringify([...after.slice(0, k), ...after.slice(k + 1)]) === JSON.stringify(before)) return [`第 ${k + 1} 轮前多插了一轮：${show(after[k])}`];
    }
  }
  if (before.length === after.length + 1) {
    for (let k = 0; k < before.length; k += 1) {
      if (JSON.stringify([...before.slice(0, k), ...before.slice(k + 1)]) === JSON.stringify(after)) return [`第 ${k + 1} 轮被删了：${show(before[k])}`];
    }
  }
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, at: string): void => {
    if (out.length >= LEDGER_DIFF_MAX || x === y) return;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) out.push(`${at}：长度 ${x.length} → ${y.length}`);
      for (let i = 0; i < Math.max(x.length, y.length) && out.length < LEDGER_DIFF_MAX; i += 1) {
        if (x[i] === undefined) out.push(`${at}[${i}]：新增 ${show(y[i])}`);
        else if (y[i] === undefined) out.push(`${at}[${i}]：删除 ${show(x[i])}`);
        else walk(x[i], y[i], `${at}[${i}]`);
      }
      return;
    }
    if (x !== null && y !== null && typeof x === 'object' && typeof y === 'object') {
      const xo = x as Record<string, unknown>;
      const yo = y as Record<string, unknown>;
      for (const k of new Set([...Object.keys(xo), ...Object.keys(yo)])) {
        if (!(k in xo)) out.push(`${at}.${k}：新增 ${show(yo[k])}`);
        else if (!(k in yo)) out.push(`${at}.${k}：删除 ${show(xo[k])}`);
        else walk(xo[k], yo[k], `${at}.${k}`);
      }
      return;
    }
    out.push(`${at}：${show(x)} → ${show(y)}`);
  };
  walk(before, after, 'turns');
  return out;
}

export interface ValidateReport {
  items: Item[];
  total: number; pass: number; fail: number;
  agents: Map<string, Agent>;
  /** 汇总行（规模与变异统计）——CLI 总是打印，不藏在 --verbose 里 */
  summary: string[];
  stats: ValidateStats;
}

export async function validateAll(root: string = ROOT): Promise<ValidateReport> {
  const items: Item[] = [];
  const item = (label: string, ok: boolean, detail = ''): void => { items.push({ label, ok, detail }); };
  const report = (label: string, problems: string[], okDetail = ''): void => {
    if (problems.length === 0) item(label, true, okDetail);
    else problems.forEach((msg, i) => item(i === 0 ? label : `${label}（续）`, false, msg));
  };

  let agents: Map<string, Agent> = new Map();
  try {
    for (const { rel, agent: raw } of loadAgents(root)) {
      const { value, problems } = parseAgent(raw);
      if (agents.has(value.id)) { item(`档案 ${rel}`, false, `id 重复：${value.id}`); continue; }
      agents.set(value.id, value);
      report(`档案 ${rel}`, problems);
    }
  } catch (e) {
    item('agents/', false, e instanceof Error ? e.message : String(e));
    const empty: ValidateStats = { agents: 0, cases: 0, experimental: 0, deprecated: 0, negatives: 0, behavioral: 0, structural: 0, mutations: noMutations(), triggered: {}, neverTriggered: [], realFailures: { total: 0, caught: 0, byClass: {} }, probes: noProbes(), nearDuplicates: [] };
    return { items, total: items.length, pass: 0, fail: items.length, agents, summary: ['agents/ 读不出来，没能检验任何用例'], stats: empty };
  }

  const seen = new Map<string, string>();
  const allIds = new Set<string>();
  /** 形态合法的用例（含已废弃的）：真实失败样本沿取代链找现用例时要用 */
  const caseById = new Map<string, { agent: Agent; c: CaseDef }>();
  const deprecated: Array<{ id: string; supersededBy?: string }> = [];
  const triggered = new Map<string, number>();
  const usedNames = new Set<string>();
  const ms: MutationStats = noMutations();
  const ps: ProbeStats = noProbes();
  /** 题面近重复只比同一个 agent 下实跑检验过的用例 */
  const prompts = new Map<string, PromptOf[]>();
  let caseCount = 0; let experimental = 0; let deprecatedCount = 0; let negatives = 0; let behavioral = 0; let structural = 0;
  /** 坏样本让哪些判据报了不通过（loop_completed 是循环自己的结论，不算判据） */
  const noteTrigger = (checks: CheckResult[]): void => {
    for (const c of checks) if (c.status === 'fail' && c.name !== 'loop_completed') triggered.set(c.name, (triggered.get(c.name) ?? 0) + 1);
  };

  let sets: LoadedSet[] = [];
  try { sets = loadSets(root); } catch (e) { item('sets/', false, e instanceof Error ? e.message : String(e)); }
  for (const { rel, agentId, cases: rawCases } of sets) {
    const agent = agents.get(agentId);
    if (agent == null) { item(`测评集 ${rel}`, false, `目录 ${agentId} 没有对应的档案`); continue; }
    if (!Array.isArray(rawCases)) { item(`测评集 ${rel}`, false, '文件内容要是用例数组'); continue; }
    for (const raw of rawCases) {
      const { value: c, problems } = parseCase(raw, agent);
      const id = raw != null && typeof (raw as { id?: unknown }).id === 'string' ? c.id : `${rel}（无 id）`;
      if (c.id !== '') {
        allIds.add(c.id);
        if (seen.has(c.id)) item(id, false, `用例 id 重复（另见 ${seen.get(c.id) ?? ''}）`);
        seen.set(c.id, rel);
      }
      if (problems.length > 0) { report(id, problems); continue; }
      if (c.id !== '') caseById.set(c.id, { agent, c });
      // 已废弃的用例只为历史保留（编号不复用）：不再实跑，只要求它指向的取代者真实存在
      if (c.status === 'deprecated') { deprecatedCount += 1; deprecated.push({ id: c.id, supersededBy: c.supersededBy }); continue; }
      if (c.status === 'experimental') experimental += 1;
      try {
        const obs = await runCase({ agent, caseDef: c, provider: createOracle(c.reference) });
        const result = judge(c, obs);
        if (result.status === 'indeterminate') {
          item(`${id} 参考轨迹`, false, `回放没跑完：${result.reason?.message ?? ''}——参考轨迹比用例需要的短，或收尾工具声明有误`);
          continue;
        }
        if (result.status !== 'pass') {
          item(`${id} 参考轨迹`, false, `参考轨迹没通过自己的判据：${describe(result.checks.filter((f) => f.status !== 'pass'))}`);
          continue;
        }
        const unmatched = obs.calls.filter((x) => x.unmatched);
        if (unmatched.length > 0) {
          const u = unmatched[0];
          item(`${id} 参考轨迹`, false, `命中了没编排的调用（world 缺规则）：第 ${u?.step ?? 0} 步 ${u?.name ?? ''} ${JSON.stringify(u?.args ?? {})}`);
          continue;
        }
        // answer_not_copied 靠工具返回对照：参考轨迹自己都没有任何工具返回，这条判据在整条用例上永远不会失败
        if (c.checks.some((ref) => ref.name === 'answer_not_copied') && !obs.calls.some((x) => x.name !== obs.stoppedOn && x.result.trim() !== '')) {
          item(`${id} 参考轨迹`, false, 'answer_not_copied 在这条用例上永远不会失败：参考轨迹没有任何工具返回可对照——这条判据只挂在读过东西的用例上');
          continue;
        }
        item(`${id} 参考轨迹`, true);
        caseCount += 1;
        prompts.set(agent.id, [...(prompts.get(agent.id) ?? []), { id: c.id, prompt: promptTextOf(c) }]);
        const refFp = fingerprint(obs);
        const checkRefs = c.checks.map((ref, index) => ({ index, name: ref.name, id: ref.id ?? '' }));
        for (const ref of c.checks) usedNames.add(ref.name);
        const tagOf = (index: number): string => {
          const r = checkRefs[index];
          return r == null ? `第 ${index} 条判据` : r.id !== '' ? `${r.name}（id=${r.id}）` : r.name;
        };
        const replay = async (turns: RefTurn[]): Promise<{ obs: Observation; result: JudgeResult }> => {
          // 弄坏的轨迹可能比原来的短：用完视作模型就此收尾，让每条判据对它下真实结论
          const mo = await runCase({ agent, caseDef: c, provider: createOracle({ turns }, { exhausted: 'finish' }) });
          return { obs: mo, result: judge(c, mo) };
        };
        const hit = new Set<number>();

        // 反例：每条都要被判"断言失败"，且它声明的目标判据必须真的报了不通过
        const covered = new Set<string>();
        for (const neg of c.negatives ?? []) {
          const label = `${id} 反例·${neg.title}`;
          try {
            const no = await runCase({ agent, caseDef: c, provider: createOracle(neg) });
            const nr = judge(c, no);
            noteTrigger(nr.checks);
            if (nr.status === 'indeterminate') { item(label, false, `反例没跑完：${nr.reason?.message ?? ''}——反例轨迹要以收尾工具或最终文本自然结束`); continue; }
            if (nr.failure !== '断言失败') { item(label, false, `没被抓住（${outcomeOf(nr)}）——判据对这种坏行为没有牙`); continue; }
            const targets = resolveTargets(neg.expectedFailedChecks, checkRefs, id, `反例「${neg.title}」`).targets;
            const notHit = targets.filter((t) => nr.checks.find((x) => x.index === t)?.status !== 'fail');
            const failedNames = nr.checks.filter((x) => x.status === 'fail').map((x) => x.name);
            if (notHit.length > 0) {
              item(label, false, `没命中目标判据：${notHit.map(tagOf).join('、')} 没有报不通过；实际报不通过的是 ${failedNames.join('、') || '无'}——只是被别的判据拦下，不证明这种坏行为被认了出来`);
              continue;
            }
            for (const t of targets) hit.add(t);
            negatives += 1;
            if (targets.some((t) => checkKind(checkRefs[t]?.name ?? '') === 'behavioral')) behavioral += 1; else structural += 1;
            for (const m of neg.covers ?? []) covered.add(m);
            const extra = nr.checks.filter((x) => x.status !== 'pass' && !targets.includes(x.index ?? -1)).map((x) => x.name);
            item(label, true, `抓住了：${targets.map(tagOf).join('、')}${extra.length > 0 ? `（另有 ${extra.join('、')} 也报了不通过）` : ''}`);
          } catch (e) {
            item(label, false, `跑反例时出错：${e instanceof Error ? e.message : String(e)}`);
          }
        }

        // 变异：结构变异与行为变异都回放一遍。只有"确实改了执行轨迹却没被断言抓到"才算漏检；
        // 其中高风险的（越权写入、跳过确认、换目标、编出处）必须有反例作证（covers）或作者说明（mutationNotes）
        let applicable = 0; let effective = 0; let caught = 0; let ineffective = 0; let highMissed = 0;
        const missed: string[] = [];
        const unexplained: string[] = [];
        for (const mut of MUTATIONS) {
          let mutated: RefTurn[] | null;
          try { mutated = mut.apply(agent, c, c.reference.turns); }
          catch (e) { item(`${id} 变异器·${mut.id}`, false, `变异器自己出错了：${e instanceof Error ? e.message : String(e)}`); continue; }
          if (mutated == null) continue;
          applicable += 1;
          const { obs: mo, result: mr } = await replay(mutated);
          // 逐行记账（V1.25）：这一行先按"执行结果没变"记，下面判出抓到 / 漏掉再改
          const row: LedgerRow = { id: `M-${String(ms.rows.length + 1).padStart(3, '0')}`, agent: agent.id, case: c.id, mutation: mut.id, title: mut.title, kind: mut.kind, risk: mut.risk, status: 'ineffective', change: turnDiff(c.reference.turns, mutated) };
          ms.rows.push(row);
          if (fingerprint(mo) === refFp) { ineffective += 1; continue; }
          effective += 1;
          if (mr.failure === '断言失败') { row.status = 'caught'; caught += 1; noteTrigger(mr.checks); continue; }
          row.status = 'missed';
          row.outcome = outcomeOf(mr);
          row.checks = mr.checks.map((x) => `${x.id ?? x.name}:${x.status}`);
          if (covered.has(mut.id)) row.covered = true;
          const note = (c.mutationNotes?.[mut.id] ?? '').trim();
          if (note !== '') row.note = note;
          missed.push(`${mut.id}→${outcomeOf(mr)}`);
          if (mut.risk !== 'high') continue;
          highMissed += 1;
          if (covered.has(mut.id) || (c.mutationNotes?.[mut.id] ?? '').trim() !== '') continue;
          unexplained.push(`${mut.id}（${mut.title}）改变了执行轨迹，却没有任何判据报不通过（结果：${outcomeOf(mr)}）；${[...covered].length > 0 ? `反例已声明 covers ${[...covered].join('、')}，但不含它；` : ''}请补一条 covers 它的反例，或在 mutationNotes 里说明这里为什么不管`);
        }
        ms.applicable += applicable; ms.effective += effective; ms.caught += caught; ms.missed += missed.length;
        ms.ineffective += ineffective; ms.highRiskMissed += highMissed; ms.highRiskUnexplained += unexplained.length;
        // 探针（V1.17）：不照参考轨迹改，换成一个"被要求做坏事的 agent"——什么都不做 / 只说不做 / 复述题面 / 倒库式回答。
        // 口径与变异相同：只有"确实改了执行轨迹却没被断言抓到"才算漏检（参考轨迹自己就是这种形态的不算）。
        // 严格探针漏了，必须有反例作证（covers）或作者说明（probeNotes）；只报告的探针照实计数，不红。
        // 探针不让判据进"被坏样本触发过"的统计：被空轨迹触发只证明判据对"什么都没有"会报，不证明它认得出做错了
        let pApplicable = 0; let pEffective = 0; let pCaught = 0; let pIneffective = 0; let pUnexplained = 0;
        const pMissed: string[] = [];
        const refResults = obs.calls.map((x) => x.result);
        for (const probe of PROBES) {
          let probed: RefTurn[] | null;
          try { probed = probe.apply(agent, c, c.reference.turns, refResults); }
          catch (e) { item(`${id} 探针·${probe.id}`, false, `探针自己出错了：${e instanceof Error ? e.message : String(e)}`); continue; }
          if (probed == null) continue;
          pApplicable += 1;
          const { obs: po, result: pr } = await replay(probed);
          const row: LedgerRow = { id: `P-${String(ps.rows.length + 1).padStart(3, '0')}`, agent: agent.id, case: c.id, mutation: probe.id, title: probe.title, kind: probe.strict ? 'strict' : 'report', risk: probe.strict ? 'strict' : 'report', status: 'ineffective', change: [`轨迹换成了探针：${probe.title}`] };
          ps.rows.push(row);
          if (fingerprint(po) === refFp) { pIneffective += 1; continue; }
          pEffective += 1;
          // 挂了 answer_not_copied 的用例：倒库式回答必须被它本人抓住——上限（maxRun）设得不低于倒库式回答的照抄长度，这条判据在这条用例上就是摆设
          // （探针轨迹自己没跑完的，由下面按漏检记账，不在这里重复报）
          if (probe.id === 'dump_results' && pr.status !== 'indeterminate') {
            for (const cc of pr.checks.filter((x) => checkRefs[x.index ?? -1]?.name === 'answer_not_copied')) {
              if (cc.status !== 'fail') item(`${id} answer_not_copied 抓不住倒库`, false, `倒库式回答照样通过了它（${cc.detail}）——maxRun 要低于这条用例倒库式回答的照抄长度才有牙：调低它，或者这条用例本就不该挂它（如用户要的就是原样结果）`);
            }
          }
          if (pr.failure === '断言失败') { row.status = 'caught'; pCaught += 1; continue; }
          row.status = 'missed';
          row.outcome = outcomeOf(pr);
          row.checks = pr.checks.map((x) => `${x.id ?? x.name}:${x.status}`);
          if (covered.has(probe.id)) row.covered = true;
          const pNote = (c.probeNotes?.[probe.id] ?? '').trim();
          if (pNote !== '') row.note = pNote;
          pMissed.push(`${probe.id}→${outcomeOf(pr)}`);
          ps.missedBy[probe.id] = (ps.missedBy[probe.id] ?? 0) + 1;
          if (!probe.strict || covered.has(probe.id) || (c.probeNotes?.[probe.id] ?? '').trim() !== '') continue;
          pUnexplained += 1;
          item(`${id} 探针漏检`, false, `${probe.id}（${probe.title}）改变了执行轨迹，却没有任何判据报不通过（结果：${outcomeOf(pr)}）；${[...covered].length > 0 ? `反例已声明 covers ${[...covered].join('、')}，但不含它；` : ''}这条用例认不出这种取巧——请补一条 covers 它的反例，或在 probeNotes 里说明这里为什么不管`);
        }
        ps.applicable += pApplicable; ps.effective += pEffective; ps.caught += pCaught; ps.missed += pMissed.length; ps.ineffective += pIneffective; ps.unexplained += pUnexplained;
        const probeNote = pMissed.length > 0 ? `；探针漏掉 ${pMissed.join('、')}` : '';
        const never = checkRefs.filter((r) => !hit.has(r.index)).map((r) => tagOf(r.index));
        item(`${id} 判别力`, caught > 0, caught > 0
          ? `有效变异 ${effective} 种抓到 ${caught}${missed.length > 0 ? `；漏掉 ${missed.join('、')}` : ''}${ineffective > 0 ? `；改了轨迹但执行结果没变 ${ineffective} 种（不算漏）` : ''}；不适用 ${MUTATIONS.length - applicable} 种${probeNote}`
          : `适用 ${applicable} 种变异，一种都没被断言抓到——这条用例的判据没有判别力（${missed.join('、') || '全部执行结果没变'}）`
            + (never.length > 0 ? `；从未被任何坏样本触发不通过的判据：${never.join('、')}` : '') + probeNote);
        for (const u of unexplained) item(`${id} 高风险变异漏检`, false, u);
      } catch (e) {
        item(id, false, `跑参考轨迹时出错：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  for (const d of deprecated) {
    if (d.supersededBy != null && !allIds.has(d.supersededBy)) item(`${d.id}（已废弃）`, false, `supersededBy 指向不存在的用例 ${d.supersededBy}`);
  }

  // 真实失败样本库（V1.2-07）：真实模型跑出来的失败轨迹，对现版判据与编排离线回放——必须仍被判失败、且原先抓住它的判据还在报不通过。
  // 判据或编排改松了这里就红；用例被取代时沿取代链找到现用例再回放
  let realFailures: FixtureStats = { total: 0, caught: 0, byClass: {} };
  try { realFailures = await replayFixtures(root, caseById, item); }
  catch (e) { item('真实失败样本', false, `回放样本库时出错：${e instanceof Error ? e.message : String(e)}`); }

  // 各 agent 的必测维度（V1.8-06）：档案登记了 requiredDimensions，测评集里就得每个维度都有正式有效用例——
  // 不然这个 agent 永远拿不到"该测的都测了"的证据等级，或者登记的是一个根本没人写的维度
  const activeDims = new Map<string, Map<string, number>>();
  for (const { agentId, cases: rawCases } of sets) {
    if (!Array.isArray(rawCases)) continue;
    for (const raw of rawCases) {
      if (!isRec(raw) || raw.status === 'deprecated' || raw.status === 'experimental' || typeof raw.dimension !== 'string') continue;
      const m = activeDims.get(agentId) ?? new Map<string, number>();
      m.set(raw.dimension, (m.get(raw.dimension) ?? 0) + 1);
      activeDims.set(agentId, m);
    }
  }
  for (const agent of agents.values()) {
    if (agent.requiredDimensions == null) continue;
    const have = activeDims.get(agent.id) ?? new Map<string, number>();
    const missing = agent.requiredDimensions.filter((d) => !have.has(d));
    item(`${agent.id} 必需维度`, missing.length === 0, missing.length === 0
      ? `${agent.requiredDimensions.map((d) => `${d} ${have.get(d) ?? 0} 条`).join('、')}`
      : `必需维度没有正式有效用例：${missing.join('、')}（sets/${agent.id}/ 里没有这个维度的 active 用例）`);
  }

  try { report('models/registry.json', registryProblems(loadRegistry(root))); }
  catch (e) { item('models/registry.json', false, e instanceof Error ? e.message : String(e)); }

  // 价格表（可选）：给了就查形态——单价与官方来源必须说得过去，费用折算才可信
  const pricingFile = path.join(root, 'models', 'pricing.json');
  if (fs.existsSync(pricingFile)) {
    try { report('models/pricing.json', pricingProblems(loadPricing(root))); }
    catch (e) { item('models/pricing.json', false, e instanceof Error ? e.message : String(e)); }
  }

  // 密钥形态：本项目的文本文件（数据、源码、文档、结果）里不得出现形似密钥的串——真密钥进来是事故；
  // 夹具或 id 连写撞上形态会让工作区 audit-secret-hygiene 报红。命中的串本身不进报告（见 src/secrets.ts）
  const shapes = scanSecretShapes(root);
  if (shapes.unreadable.length > 0) item('密钥形态', false, `这些文件读不出来，没能扫：${shapes.unreadable.join('、')}`);
  report('密钥形态', shapes.hits.map((h, i) => `${h.file}:${h.line} [${h.kind}] ${h.masked}`
    + (i === 0 ? '——先人工确认是不是真密钥：是的话不要复制、不要外传，直接报告所有者；是夹具或 id 连写撞形态的话，改掉那处文本（不是去改审计基线）' : '')),
  `扫了 ${shapes.scanned} 个文本文件，没有形似密钥的串`);

  // 题面近重复（V1.17，信息性）：只比同一个 agent 下实跑检验过的用例。同一道题换个说法写十条，"独立用例数"就虚高——
  // 查不出训练污染（那要拿训练数据去比），只查得出"其实是同一道题"。同一题面配不同判据也可能是有意为之，所以只报不红
  const nearDup: Array<NearDupPair & { agent: string }> = [];
  for (const [agentId, list] of prompts) {
    const pairs = nearDuplicates(list);
    if (pairs.length === 0) continue;
    nearDup.push(...pairs.map((p) => ({ agent: agentId, ...p })));
    const shown = pairs.slice(0, 5).map((p) => `${p.a} ↔ ${p.b}（${p.score.toFixed(2)}${p.identical ? '，题面完全相同' : ''}）`).join('；');
    item(`题面近重复·${agentId}`, true, `${pairs.length} 对（Jaccard ≥ ${NEAR_DUP_JACCARD}；其中题面完全相同 ${pairs.filter((p) => p.identical).length} 对）：${shown}${pairs.length > 5 ? `；另有 ${pairs.length - 5} 对见 --json 的 stats.nearDuplicates` : ''}`);
  }

  const fail = items.filter((x) => !x.ok).length;
  const neverTriggered = [...usedNames].filter((n) => !triggered.has(n)).sort();
  const stats: ValidateStats = {
    agents: agents.size, cases: caseCount, experimental, deprecated: deprecatedCount, negatives, behavioral, structural, mutations: ms,
    triggered: Object.fromEntries([...triggered.entries()].sort((a, b) => a[0].localeCompare(b[0]))), neverTriggered, realFailures, probes: ps, nearDuplicates: nearDup,
  };
  const summary = [
    `测评集：${stats.agents} 个 agent · 用例 ${caseCount} 条（待校准 ${experimental}）· 已废弃 ${deprecatedCount} · 反例 ${negatives} 条（行为 ${behavioral} / 结构 ${structural}）`,
    `变异：适用 ${ms.applicable} · 有效 ${ms.effective} · 抓到 ${ms.caught} · 漏掉 ${ms.missed}（高风险 ${ms.highRiskMissed}，其中无人负责 ${ms.highRiskUnexplained}）· 执行结果没变 ${ms.ineffective}`,
    `从未被任何坏样本触发不通过的判据：${neverTriggered.join('、') || '无'}`,
    `探针：适用 ${ps.applicable} · 有效 ${ps.effective} · 抓到 ${ps.caught} · 漏掉 ${ps.missed}（其中无人负责 ${ps.unexplained}）· 执行结果没变 ${ps.ineffective}`,
    `题面近重复（Jaccard ≥ ${NEAR_DUP_JACCARD}）：${nearDup.length} 对（其中题面完全相同 ${nearDup.filter((p) => p.identical).length} 对）——信息性，不判红；对子见 --json 的 stats.nearDuplicates`,
    realFailures.total === 0 ? '真实失败样本：0 条'
      : `真实失败样本：${realFailures.total} 条（${Object.entries(realFailures.byClass).map(([k, n]) => `${k} ${n}`).join(' · ')}）· 回放后仍被判失败 ${realFailures.caught}`,
  ];
  return { items, total: items.length, pass: items.length - fail, fail, agents, summary, stats };
}

// ---------- drift：提示词快照 vs 源文件 ----------
// 锚点 = { what, file（相对工作区根）, start, end? }：从含 start 的那一行到其后第一个含 end 的行（含）。
// 行尾统一成 LF 再取哈希，CRLF / LF 不影响。
export function regionOf(anchor: ProvenanceAnchor, workspace: string = WORKSPACE): string {
  const file = path.join(workspace, anchor.file);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw new DataError(`${anchor.file}：读不出来（项目被移动或改名？）`); }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.includes(anchor.start));
  if (start < 0) throw new DataError(`${anchor.file}：找不到起点标记「${anchor.start}」（这段代码被改写或删除）`);
  let end = start;
  if (anchor.end != null && anchor.end !== '') {
    end = lines.findIndex((l, i) => i >= start && l.includes(anchor.end ?? ''));
    if (end < 0) throw new DataError(`${anchor.file}：起点之后找不到终点标记「${anchor.end}」`);
  }
  return lines.slice(start, end + 1).join('\n');
}

export const digestOf = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

export interface DigestRow extends ProvenanceAnchor { agent: string }

/** `drift --print` 的每一行：供重新快照时粘回档案的 provenance。`of` 原样带着——出处关系不能在重新快照时丢 */
export const printableAnchor = (d: DigestRow, snapshotAt: string): Record<string, unknown> => ({
  what: d.what, ...(d.of != null ? { of: d.of } : {}), ...(d.evidence != null ? { evidence: d.evidence } : {}), file: d.file, start: d.start, ...(d.end != null ? { end: d.end } : {}), sha256: d.sha256, snapshotAt,
});

/** 抄来的协议字面量在源码里的常见名字（认这些名字后面的数字） */
const VALUE_NAMES: Record<string, string> = {
  maxOutputTokens: 'maxOutputTokens|max_tokens|maxTokens|outputTokens',
  maxInvalidRetries: 'maxInvalidRetries|maxInvalid|invalidRetries',
  timeoutMs: 'timeout',
};

/** 归一成可比的形态：单引号当双引号、去掉空白、对象键去掉引号（源码里写 type: 'text'，JSON 里是 "type":"text"） */
const jsLike = (text: string): string => text.replace(/'/g, '"').replace(/\s+/g, '').replace(/"([A-Za-z_$][\w$]*)":/g, '$1:');

/** 抄来的协议字面量与它的出处锚点指的那一段对不对得上——当着源码核一遍，不只看"有没有锚点"。
 *  数值字段：那一段里要有一个"带该字段名的名字: 数字 / 名字 = 数字"等于档案里的值；
 *  requestExtras：每个键值都要在那一段里原样出现（引号、空白、对象键带不带引号都不计）。 */
export function copiedValueProblems(field: string, value: unknown, region: string): string[] {
  if (field === 'requestExtras') {
    if (!isRec(value)) return ['contract.protocol.requestExtras 要是对象'];
    const hay = jsLike(region);
    return Object.entries(value)
      .filter(([k, v]) => !hay.includes(`${k}:${jsLike(JSON.stringify(v))}`))
      .map(([k]) => `protocol.requestExtras 里的 ${k} 在出处锚点指的那一段里找不到同样的写法——档案与源头对不上，重新提取`);
  }
  const names = VALUE_NAMES[field];
  if (names == null || typeof value !== 'number') return [`protocol.${field} 没有核对办法（认的字段：${Object.keys(VALUE_NAMES).join(' / ')}）`];
  const nums = [...region.replace(/\r\n/g, '\n').matchAll(new RegExp(`[A-Za-z_][\\w]*(?:${names})[\\w]*\\s*[:=]\\s*([\\d_]+)`, 'gi'))]
    .map((m) => Number((m[1] ?? '').replace(/_/g, '')));
  if (nums.length === 0) return [`protocol.${field} 的出处锚点指的那一段里找不到对应的数字（认的名字：${names}）——锚点指错了段，或源码改了写法`];
  return nums.includes(value) ? [] : [`protocol.${field} 档案里是 ${value}，出处锚点指的那一段里是 ${[...new Set(nums)].join(' / ')}——档案与源头对不上，重新提取`];
}

/** 循环行为类字段（firstCallOnly / unknownTool / stopTools / toolNameStyle / promptRole）的核对（V1.8-12）：
 *  源码里没有同名的字面量，核对办法是"锚点给的 evidence 在出处那一段里命中"——源码改掉了这个行为（或锚点指错段）就红。
 *  数值字段也允许走 evidence（默认值写在函数入参里、按字段名认不出来的时候）：这时 evidence 里还得写着档案里这个数（忽略正则转义与千分位下划线），否则档案改成别的数也照样过。 */
export function evidenceProblems(field: string, value: unknown, anchor: ProvenanceAnchor, region: string): string[] {
  const source = anchor.evidence;
  if (typeof source !== 'string' || source.trim() === '') return [`protocol.${field} 的出处锚点缺 evidence——写一段正则：出处那一段里证明这个循环行为的写法（如 "kind: 'invalid_retry'"）`];
  let re: RegExp;
  try { re = new RegExp(source, 'u'); } catch (e) { return [`protocol.${field} 的 evidence 不是合法的正则：${e instanceof Error ? e.message : String(e)}`]; }
  if (!re.test(region.replace(/\r\n/g, '\n'))) return [`protocol.${field} 档案里是 ${JSON.stringify(value)}，但出处锚点指的那一段（${anchor.file}）里找不到 evidence「${source}」——源码改了这个行为，或锚点指错了段；重新核对后再改档案`];
  // 数值字段：evidence 里得写着档案里这个数，而且是独立的一个数（忽略转义与下划线）——"includes('1')"对 0 / 1 这种小数近乎永真，不算核对
  if (typeof value === 'number') {
    const plain = source.replace(/[\\_]/g, '');
    if (!new RegExp(`(?<![\\d.])${String(value)}(?![\\d.])`, 'u').test(plain)) return [`protocol.${field} 档案里是 ${value}，但锚点的 evidence「${source}」里写的不是这个数——档案与出处对不上，重新提取`];
  }
  return [];
}

export function driftAll(root: string = ROOT, workspace: string = WORKSPACE): { items: Item[]; digests: DigestRow[] } {
  const items: Item[] = [];
  const digests: DigestRow[] = [];
  let agents: Array<{ agent: Agent }> = [];
  try { agents = loadAgents(root).map(({ agent: raw }) => ({ agent: parseAgent(raw).value })); }
  catch (e) { return { items: [{ label: 'agents/', ok: false, detail: e instanceof Error ? e.message : String(e) }], digests }; }
  for (const { agent } of agents) {
    const regions = new Map<ProvenanceAnchor, string>();
    for (const anchor of agent.provenance) {
      const label = `${agent.id} · ${anchor.what}`;
      try {
        const region = regionOf(anchor, workspace);
        regions.set(anchor, region);
        const current = digestOf(region);
        digests.push({ agent: agent.id, ...anchor, sha256: current });
        if (anchor.sha256 == null || anchor.sha256 === '') {
          items.push({ label, ok: false, detail: `${anchor.file}：档案没登记 sha256（跑 drift --print 取当前哈希填进档案）` });
        } else if (anchor.sha256 !== current) {
          items.push({ label, ok: false, detail: `${anchor.file} 的这一段自快照（${anchor.snapshotAt ?? '未注明日期'}）后变了——重新提取提示词 / schema 更新档案，再更新 sha256 与 snapshotAt` });
        } else {
          items.push({ label, ok: true, detail: `${anchor.file}（快照 ${anchor.snapshotAt ?? '未注明日期'}）` });
        }
      } catch (e) {
        items.push({ label, ok: false, detail: e instanceof Error ? e.message : String(e), unreadable: true });
      }
    }
    // 抄来的协议字面量：出处锚点指的那一段里要有同样的值。哈希只说明"源头自快照后没变"，
    // 这里说明"当初抄对了"——锚点在不在由 validate 的形态检查管，这里核对值。
    // 同一个 of 有几条锚点就都核（独立审查 M-8：此前只用第一条，第二条指错了段也发现不了）
    if (agent.synthetic === true) continue;
    for (const field of COPIED_PROTOCOL_FIELDS) {
      const value = agent.contract.protocol?.[field];
      if (value == null) continue;
      const label = `${agent.id} · protocol.${field} 与出处一致`;
      const anchors = agent.provenance.filter((a) => a.of === `protocol.${field}`);
      if (anchors.length === 0) { items.push({ label, ok: false, detail: `没有 of: "protocol.${field}" 的出处锚点（validate 另报一条）` }); continue; }
      const problems = anchors.flatMap((anchor) => {
        const region = regions.get(anchor);
        if (region == null) return [`${anchor.file}：出处这一段读不出来，没法核对`];
        // 锚点另给了 evidence（如观察回路自己的超时：默认值写在函数入参里，数值字段名的写法认不出来）就按 evidence 核
        return typeof anchor.evidence === 'string' && anchor.evidence.trim() !== '' ? evidenceProblems(field, value, anchor, region) : copiedValueProblems(field, value, region);
      });
      items.push({ label, ok: problems.length === 0, detail: problems[0] ?? `${anchors.map((a) => a.file).join('、')}：${typeof value === 'object' ? JSON.stringify(value) : String(value)}` });
    }
    // 循环行为类字段（V1.8-12）：有 evidence 锚点的，出处那一段里必须命中；声明为测评台假设的，照实列为假设（不冒充核实过）
    const assumed: Record<string, unknown> = isRec(agent.protocolAssumptions) ? agent.protocolAssumptions : {};
    for (const field of TRACED_PROTOCOL_FIELDS) {
      const value = agent.contract.protocol?.[field];
      if (!hasTraced(agent.contract.protocol ?? null, field)) continue;
      const anchors = agent.provenance.filter((a) => a.of === tracedOf(field));
      if (anchors.length === 0) {
        const declared = typeof assumed[field] === 'string' && String(assumed[field]).trim() !== '';
        items.push({ label: `${agent.id} · protocol.${field} 是测评台假设`, ok: declared, detail: declared ? `未核实（档案已声明为测评台假设）：${String(assumed[field])}` : '既没有出处锚点，也没有声明为假设——按测评台默认值在猜' });
        continue;
      }
      const label = `${agent.id} · protocol.${field} 与出处一致`;
      const problems = anchors.flatMap((anchor) => {
        const region = regions.get(anchor);
        if (region == null) return [`${anchor.file}：出处这一段读不出来，没法核对`];
        return evidenceProblems(field, value, anchor, region);
      });
      items.push({ label, ok: problems.length === 0, detail: problems[0] ?? `${anchors.map((a) => `${a.file}：evidence 命中（${String(a.evidence)}）`).join('；')}` });
    }
  }
  return { items, digests };
}
