// src/estimate.ts — 运行前的 token 与费用粗估（V1.2-02：每批付费试测前要给预计 token 消耗与可获得的费用估算）。
// 零成本、不联网、没有分词器：token 按字符数折算（中日韩文字 1 字 1 token，其余 3 字符 1 token——偏保守的上界口径）；
// 输出按协议的 maxOutputTokens 封顶（协议没设的按 ASSUMED_MAX_OUTPUT_TOKENS 假设，并如实标出）；
// 工具返回按这条用例 world 里最长的编排返回估。这是估算不是实测，真实用量跑完才登记进结果；
// 费用 = 官方单价 × 上面的 token 上界（折算口径，不是账单）；没登记价格、单价不可用、价格表读不出来都记 null（未知），不记 0。
import { isRec } from './jsonschema.ts';
import { renderPrompt } from './loop.ts';
import { costWithRates, loadPricing, rateEntry, usableRates, usdText, type Pricing } from './pricing.ts';
import type { Plan } from './run.ts';
import type { Agent, CaseDef, RunPricing } from './types.ts';

/** 协议没写 maxOutputTokens 时的假设输出上限（只用于估算；报告里如实标出） */
export const ASSUMED_MAX_OUTPUT_TOKENS = 4096;
const CJK = /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/gu;

export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK) ?? []).length;
  return cjk + Math.ceil((text.length - cjk) / 3);
}

/** 首轮提示的 token 估算：系统提示词（占位符已替换）+ 线上形态的工具清单 + 任务消息。 */
export function basePromptTokens(agent: Agent, c: CaseDef): number {
  const tools = agent.contract.tools.map((t) => JSON.stringify({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object' } } })).join('');
  return estimateTokens(renderPrompt(agent, c) + tools + (c.task?.messages ?? []).map((m) => m.content).join(''));
}

/** 这条用例 world 里最长的编排返回（按 JSON 文本长度计）；没有编排返回时为 0。
 *  __default__ 里的兜底返回也计入：没编排到的调用拿到的就是它（2026-12-26 深度检查：此前漏算）。 */
function longestReturnChars(c: CaseDef): number {
  let longest = 0;
  const world = c.task?.world;
  if (!isRec(world)) return 0;
  for (const [name, rules] of Object.entries(world)) {
    for (const value of name === '__default__' && isRec(rules) ? Object.values(rules) : []) longest = Math.max(longest, JSON.stringify(value)?.length ?? 0);
    for (const rule of Array.isArray(rules) ? rules : []) {
      if (isRec(rule) && 'return' in rule) longest = Math.max(longest, JSON.stringify(rule.return)?.length ?? 0);
    }
  }
  return longest;
}

/** 一条用例跑完的 token 上界：第 k 轮的提示 = 首轮提示 + 前 k−1 轮的模型输出与工具返回。 */
export function estimateCase(agent: Agent, c: CaseDef): { inputTokens: number; outputTokens: number; assumedOutputCap: boolean } {
  const protocol = agent.contract.protocol ?? {};
  const turns = c.maxTurns ?? protocol.maxTurns ?? 4;
  const cap = protocol.maxOutputTokens ?? ASSUMED_MAX_OUTPUT_TOKENS;
  // 返回文本的构成未知，按最费 token 的口径（1 字符 1 token）算；没编排任何返回时按一句 UNSCRIPTED 提示估
  const perTurn = cap + Math.max(longestReturnChars(c), 160);
  return {
    inputTokens: turns * basePromptTokens(agent, c) + (turns * (turns - 1) / 2) * perTurn,
    outputTokens: turns * cap,
    assumedOutputCap: protocol.maxOutputTokens == null,
  };
}

export interface PlanEstimate {
  basis: 'estimate';
  pricingCheckedAt: string | null;
  models: Array<{ id: string; inputTokens: number; outputTokens: number; costUsd: number | null; costNote: string | null; assumedOutputCap: boolean }>;
  /** 已知价格的部分合计；一个有价的都没有时为 null（未知） */
  totalUsd: number | null;
}

/** 粗估用的价格表：文件不存在 → 没有价格表（不是错误，价格表是可选的）；读不出来（坏 JSON）→ 当没有并带回一句说明。
 *  形态问题（单价不是数、来源缺 URL）不在这里拦——validate 会报红；折算时单价不可用自然回到"未知"。 */
export function pricingForEstimate(root: string): { pricing: Pricing | null; problem: string | null } {
  let pricing: Pricing | null;
  try { pricing = loadPricing(root); } catch { return { pricing: null, problem: '价格表读不出来，validate 会报红' }; }
  return { pricing, problem: null };
}

/** 整个计划的 token 与费用上界：逐真实模型 × 全部用例 × 重复。oracle 不发请求，不计。
 *  pricingProblem：价格表读不出来时带一句说明，让每个未知费用都有原因。
 *  recorded：续跑时开跑记下的各模型单价（start.json，V1.8-09）——给了就按它估，与这一段预算闸用的是同一份费率
 *  （两段之间改过价格表，粗估与闸不能一个按新价、一个按旧价）。 */
export function estimatePlan(plan: Plan, pricing: Pricing | null, pricingProblem: string | null = null, recorded: RunPricing | null = null): PlanEstimate {
  const models: PlanEstimate['models'] = [];
  for (const m of plan.models) {
    if (m.cfg == null) continue;
    let inputTokens = 0; let outputTokens = 0; let assumedOutputCap = false;
    for (const a of plan.agents) {
      for (const c of a.cases) {
        const e = estimateCase(a.agent, c);
        inputTokens += e.inputTokens * plan.repeat;
        outputTokens += e.outputTokens * plan.repeat;
        assumedOutputCap = assumedOutputCap || e.assumedOutputCap;
      }
    }
    // 估算不计缓存命中（跑前无从知道），所以是上界；找单价与预算闸、运行后的费用折算同一口径（先模型名、再登记 id）
    const costUsd = recorded != null
      ? costWithRates(recorded.rates[m.id] ?? null, { inputTokens, outputTokens, cacheHitTokens: 0, reasoningTokens: 0 })
      : costWithRates(usableRates(pricing, m.cfg.model, m.id), { inputTokens, outputTokens, cacheHitTokens: 0, reasoningTokens: 0 });
    const costNote = costUsd != null ? null
      : recorded != null ? `开跑时记下的单价里没有 ${m.id}（价格表核对于 ${recorded.checkedAt}）`
        : pricingProblem ?? (pricing == null ? '没有价格表' : rateEntry(pricing, m.cfg.model, m.id) === undefined ? '未登记价格' : '价格表里的单价不可用，validate 会报红');
    models.push({ id: m.id, inputTokens, outputTokens, costUsd, costNote, assumedOutputCap });
  }
  const known = models.filter((m) => m.costUsd != null);
  return {
    basis: 'estimate', pricingCheckedAt: recorded?.checkedAt ?? pricing?.checkedAt ?? null, models,
    totalUsd: known.length > 0 ? known.reduce((s, m) => s + (m.costUsd ?? 0), 0) : null,
  };
}

const tokText = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

/** dry-run 用的两行粗估文案；纯 oracle 计划返回空数组（不发请求，没有 token 可估）。 */
export function renderEstimate(est: PlanEstimate): string[] {
  if (est.models.length === 0) return [];
  const assumed = est.models.some((m) => m.assumedOutputCap);
  return [
    // 协议没设 max_tokens 的 agent，请求里就不带它——实际输出以供应商默认上限为准，可能比假设值多得多；JSON 密集的文本也比 3 字符 1 token 更费。
    // 所以这是"心里有数的粗估"，不是严格上界：真正的硬闸是 --max-calls / --max-cost。
    `token 粗估（非实测，按 3 字符 1 token 折算，不是严格上界；输出按协议上限封顶${assumed ? `，协议没设上限的按 ${ASSUMED_MAX_OUTPUT_TOKENS} 假设（请求里不带 max_tokens，实际可能更多）` : ''}）：`
      + est.models.map((m) => `${m.id} 输入 ≈ ${tokText(m.inputTokens)}、输出 ≈ ${tokText(m.outputTokens)}`).join('；'),
    `费用粗估（官方单价 × 上面的 token 粗估值，折算口径不是账单）：`
      + est.models.map((m) => (m.costUsd == null ? `${m.id} 未知（${m.costNote ?? '未知原因'}）` : `${m.id} ≈ $${usdText(m.costUsd)}`)).join('；')
      + (est.totalUsd != null ? `；已知项合计 ≈ $${usdText(est.totalUsd)}` : ''),
  ];
}

/** 请求闸低于调用上界时的提醒（2026-12-29 重出 V1.2 的 dry-run 时发现）：--max-calls 是发出前的硬闸，设得比"每条用例都跑满轮数"
 *  的调用上界还低，一批跑到一半就会把自己的请求拦成"未定·budget"——而计划输出此前只写"请求最多 N 次"，不提上界是多少。
 *  只是提醒不是拒绝：所有者可以有意把上限压得比最坏情况低。没设闸、或闸不低于上界 → null。 */
export function callsCapWarning(maxCalls: number | null, callUpperBound: number): string | null {
  if (maxCalls == null || maxCalls >= callUpperBound) return null;
  return `请求上限低于调用上界：--max-calls ${maxCalls} < ${callUpperBound}——每条用例都跑满轮数时，最后 ${callUpperBound - maxCalls} 次请求会在发出前被自己的闸拦掉，记"未定·budget"。要跑完整批就给一个 ≥ ${callUpperBound} 的值。`;
}
