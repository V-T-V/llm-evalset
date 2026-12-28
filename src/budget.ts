// src/budget.ts — 真实请求的预算闸（V1.4-03 起管四样：请求数、输入 token、输出 token、费用）。
// 请求预算在每一次 HTTP 请求（首次与重试）发出之前原子扣减——检查与扣减在同一个同步函数里，
// JavaScript 单线程，并发也越不过去；token 与费用只能在响应回来后入账（请求前无法确知用量），
// 所以它们的语义是「入账后超限，接下来的轮次不再发出」：不承诺绝对上限，如实披露（见 README）。
// 没发出去的请求（缺凭证、配置错）不消耗任何预算。费用换算由调用方注入（src/pricing.ts），本模块不读文件。
// V1.8：token 与费用按"每一次尝试"入账（不再是整轮合计），费用按这一次尝试所属模型自己的单价折算；
// 用量未知的尝试（超时、网络错误、5xx、没报用量的 200、发出后没有结果）把"未知"这个事实独立记下来——
// 设了 token / 费用额度就失败即关闭，续跑时逐笔重放，关着的闸不会因为换了进程就重新打开。
import { Indeterminate } from './errors.ts';
import { usdText } from './pricing.ts';
import type { Usage } from './types.ts';

export interface BudgetSpec {
  /** 最多发多少次真实 HTTP 请求（--max-calls）；null = 不限 */
  maxCalls?: number | null;
  /** 整次运行累计输入 token 上限（--max-input-tokens） */
  maxInputTokens?: number | null;
  /** 整次运行累计输出 token 上限（--max-output-tokens） */
  maxOutputTokens?: number | null;
  /** 整次运行累计费用上限（--max-cost，USD，按价格表折算） */
  maxCost?: number | null;
  /** 用量 → 费用（USD），按模型各自的单价；没价格表时为 null（费用预算无从谈起，由 CLI 在起跑前拒绝） */
  costOf?: ((usage: Usage, model: string) => number | null) | null;
}

/** 续跑时逐笔重放的此前的消耗：每次尝试一笔（哪个模型、多少用量；用量未知的带 unknown 标记） */
export interface SpentUsage { model: string; usage: Usage }
export type CarrySpent = { requests: number; denied: number; usages: Array<Usage | SpentUsage> };

const fmt = (n: number): string => Number.isFinite(n) ? String(n) : '∞';
const uniq = (list: string[]): string[] => [...new Set(list)];

export class CallBudget {
  readonly maxCalls: number;
  readonly maxInputTokens: number | null;
  readonly maxOutputTokens: number | null;
  readonly maxCost: number | null;
  private readonly costOf: ((usage: Usage, model: string) => number | null) | null;
  /** 实际发出的请求数 */
  used = 0;
  /** 因请求额度不足被拒的请求次数 */
  denied = 0;
  /** 已入账的输入 / 输出 token 与费用（USD） */
  inputTokens = 0;
  outputTokens = 0;
  costUsd = 0;
  /** 哪条额度已经爆了（给中止原因用；一旦爆了保持不变）。usage = 有尝试拿不到用量，token 与费用都无从入账 */
  tripped: 'calls' | 'input' | 'output' | 'cost' | 'usage' | null = null;
  /** 费用这条额度是因为"算不出"而拦下的（不是花超了）：单价缺失或不可用——算不出就守不住上限 */
  private costUnknown = false;
  /** 有过"拿不到用量"的入账：下面几项累计只是报了用量的那部分 */
  usageUnknown = false;
  /** 用量未知的尝试落在哪些模型上（去重）——未知事实独立保存，不混进累计值里被冲掉 */
  unknownModels: string[] = [];

  constructor(spec: BudgetSpec = {}) {
    this.maxCalls = spec.maxCalls == null ? Number.POSITIVE_INFINITY : spec.maxCalls;
    this.maxInputTokens = spec.maxInputTokens ?? null;
    this.maxOutputTokens = spec.maxOutputTokens ?? null;
    this.maxCost = spec.maxCost ?? null;
    this.costOf = spec.costOf ?? null;
    // 设了费用上限却给不出折算函数：从第一笔起就守不住上限 → 一开始就视为额度已尽，一个付费请求都不放出去
    if (this.maxCost != null && this.costOf == null) { this.tripped = 'cost'; this.costUnknown = true; }
  }

  get limited(): boolean { return Number.isFinite(this.maxCalls) || this.maxInputTokens != null || this.maxOutputTokens != null || this.maxCost != null; }
  /** 任何一条额度已尽：循环在每轮开始前看它，爆了就不再去调模型 */
  get exhausted(): boolean { return this.tripped != null || this.used >= this.maxCalls; }

  /** 发请求之前调用。任何一条额度已尽（含费用算不出）都拿不到请求额度——抛"未定·budget"。 */
  take = (): void => {
    if (this.tripped == null && this.used >= this.maxCalls) this.tripped = 'calls';
    if (this.tripped != null) {
      this.denied += 1;
      throw new Indeterminate('budget', this.why());
    }
    this.used += 1;
  };

  /** 循环在轮次开始处发现额度已尽（没走到 take）：这一次没发出去的请求如实记入被拒次数——哪一条额度拦的都算
   *  （2026-12-26 深度检查：此前只在设了请求上限时才计数，费用 / token 额度拦下的轮次被漏记）。 */
  deny = (): void => {
    if (this.limited) this.denied += 1;
  };

  /** 续跑：把此前分段已经发生的消耗接着记账。预算是对整次运行说的，不是对最后这一段——
   *  按流水账逐笔重放（不是一次性加汇总数），超限的判定照 account 的规矩重算一遍，此前爆掉的额度这一段开头就是爆的；
   *  用量未知的尝试同样重放：设了 token / 费用额度，闸在上一段关了，这一段开头还是关的——续跑不能绕过。
   *  acceptUnknown：所有者明确接受此前的未知用量（run --resume --accept-unknown-usage）——只解开"因为未知而关"的这一道，
   *  已入账超限的（input / output / cost）照旧关着。 */
  carry = (spent: CarrySpent, acceptUnknown = false): void => {
    this.used += spent.requests;
    this.denied += spent.denied;
    for (const u of spent.usages) {
      if ('model' in u && 'usage' in u) this.account(u.usage, u.model); else this.account(u);
    }
    if (acceptUnknown && this.tripped === 'usage') this.tripped = null;
  };

  /** 一次尝试有了结果之后入账（成功或任何未定，每次尝试只结算一次）：token 与费用。超限不回滚（这些消耗真实发生了），只是把后续轮次拦下。
   *  usage 为 null = 这一次拿不到用量（见文件头）：按未知处理。
   *  设了费用上限时，有一笔折算不出费用（null 或 NaN）同样拦下后续——算不出就守不住上限，不能当 0 放过去。
   *  拿不到用量同理：token 与费用都无从入账，设了 token / 费用额度就拦下后续。 */
  account = (usage: Usage | null, model = ''): void => {
    if (usage == null) usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0, unknown: true };
    // 用量不是非负有限数（NaN / 负数）同样按未知处理：不能让一笔坏入账把累计值变成 NaN——之后比大小永远不成立，闸就废了
    const bad = !Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens) || usage.inputTokens < 0 || usage.outputTokens < 0;
    const unknown = usage.unknown === true || bad;
    if (!bad) { this.inputTokens += usage.inputTokens; this.outputTokens += usage.outputTokens; }
    if (unknown) {
      this.usageUnknown = true;
      if (model !== '' && !this.unknownModels.includes(model)) this.unknownModels.push(model);
    }
    let costKnown = true;
    if (this.maxCost != null) {
      if (unknown) costKnown = false; // 用量未知：费用同样算不出，不入账
      else {
        const usd = this.costOf?.(usage, model); // 没有折算函数也算不出
        if (usd != null && Number.isFinite(usd)) this.costUsd += usd;
        else costKnown = false;
      }
    }
    if (this.tripped == null) {
      if (this.maxInputTokens != null && this.inputTokens > this.maxInputTokens) this.tripped = 'input';
      else if (this.maxOutputTokens != null && this.outputTokens > this.maxOutputTokens) this.tripped = 'output';
      else if (unknown && (this.maxCost != null || this.maxInputTokens != null || this.maxOutputTokens != null)) this.tripped = 'usage';
      else if (this.maxCost != null && !costKnown) { this.tripped = 'cost'; this.costUnknown = true; }
      else if (this.maxCost != null && this.costUsd > this.maxCost) this.tripped = 'cost';
    }
  };

  /** 中止原因的一句话说明（区分爆的是哪条额度） */
  readonly why = (): string => {
    switch (this.tripped) {
      case 'input': return `输入 token 预算已超（上限 ${fmt(this.maxInputTokens ?? 0)}，已入账 ${this.inputTokens}）`;
      case 'output': return `输出 token 预算已超（上限 ${fmt(this.maxOutputTokens ?? 0)}，已入账 ${this.outputTokens}）`;
      case 'usage': return `有尝试接口没有报用量（超时、网络错误、失败响应，或在途被中断）——token 与费用都无从入账，守不住上限，后续轮次全部拦下${this.unknownWhere()}`;
      case 'cost': return this.costUnknown
        ? `费用预算设了（上限 $${usdText(this.maxCost ?? 0)}），但按价格表折算不出费用（没有可用单价，或单价不是非负数）——算不出就守不住上限，后续轮次全部拦下；先修 models/pricing.json（validate 会报红）`
        : `费用预算已超（上限 $${usdText(this.maxCost ?? 0)}，已入账 $${usdText(this.costUsd)}；按价格表折算，非账单）`;
      default: return `本次运行的请求预算已用完（上限 ${fmt(this.maxCalls)} 次）`;
    }
  };

  /** 用量未知的尝试落在哪些模型上（给中止原因与续跑提示用） */
  unknownWhere = (): string => this.unknownModels.length > 0 ? `（涉及模型：${uniq(this.unknownModels).join('、')}；逐次清单看 inspect）` : '';
}
