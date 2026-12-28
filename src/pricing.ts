// src/pricing.ts — 模型价格登记与费用折算（V1.4-01/02）。
// 铁律：价格只从 models/pricing.json 读，登记时必须核对官方来源（sources 里带 URL）；算不出的费用是 null（未知），
// 绝不显示 0。费用口径分三种：运行前估算、按实际用量的折算（本文件做的）、供应商账单确认——前两种都不是账单。
import fs from 'node:fs';
import path from 'node:path';
import { isRec } from './jsonschema.ts';
import type { Usage } from './types.ts';

/** 每 1M token 的单价（USD） */
export interface Rates { input: number; cacheHit: number; output: number; note?: string }

export interface Pricing {
  schemaVersion: number;
  currency: string;
  checkedAt: string;
  unit: string;
  sources: Array<{ provider: string; url: string; note?: string }>;
  per1m: Record<string, Rates>;
  notes?: string[];
}

export interface PricingProblem { problem: string }

/** 读价格表；文件不存在 → null（所有费用未知，不报错——价格表是可选的）。坏 JSON 由调用方当数据问题报。 */
export function loadPricing(root: string): Pricing | null {
  const file = path.join(root, 'models', 'pricing.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8') as string) as Pricing;
}

/** 价格表的形态检查（validate 用）：单价要是非负数，来源要带 URL。 */
export function pricingProblems(pricing: unknown): string[] {
  const p: string[] = [];
  if (!isRec(pricing)) return ['pricing.json 要是对象'];
  if (pricing.schemaVersion !== 1) p.push('schemaVersion 要是 1');
  if (pricing.currency !== 'USD') p.push('currency 只认 USD（本系统的折算口径）');
  if (typeof pricing.checkedAt !== 'string' || pricing.checkedAt.trim() === '') p.push('checkedAt 要是非空字符串（哪天核对的官方价格）');
  const sources = Array.isArray(pricing.sources) ? pricing.sources : null;
  if (sources == null || sources.length === 0) p.push('sources 要是非空数组（价格必须带官方来源 URL）');
  else sources.forEach((s, i) => {
    if (!isRec(s) || typeof s.provider !== 'string' || !/^https?:\/\//.test(String(s.url ?? ''))) p.push(`sources[${i}] 要有 provider 与 http(s) URL`);
  });
  const per = isRec(pricing.per1m) ? pricing.per1m : null;
  if (per == null) p.push('per1m 要是对象（模型 id → 每 1M token 单价）');
  else for (const [id, rates] of Object.entries(per)) {
    if (!ratesUsable(rates)) p.push(`per1m.${id} 的 input / cacheHit / output 要是非负数`);
  }
  return p;
}

/** 这份单价能不能拿来算钱：三项都得是非负有限数。价格表坏了（validate 会报红）时折算一律回到"未知"，绝不产出 NaN 冒充数字。 */
export function ratesUsable(rates: unknown): rates is Rates {
  if (!isRec(rates)) return false;
  return ['input', 'cacheHit', 'output'].every((k) => { const v = rates[k]; return typeof v === 'number' && Number.isFinite(v) && v >= 0; });
}

/** 模型在价格表里的登记项（按给定的名字顺序找，一般是先模型名、再登记 id；找到第一个就定，不管可不可用）；没有 → undefined。 */
export function rateEntry(pricing: Pricing | null, ...names: Array<string | null | undefined>): unknown {
  const per = isRec(pricing?.per1m) ? pricing.per1m : null;
  for (const name of names) {
    if (name == null || per == null || !Object.hasOwn(per, name)) continue;
    return per[name];
  }
  return undefined;
}

/** 某个模型可用的单价；没登记或单价不可用 → null。 */
export function usableRates(pricing: Pricing | null, ...names: Array<string | null | undefined>): Rates | null {
  const entry = rateEntry(pricing, ...names);
  return ratesUsable(entry) ? entry : null;
}

/** 可用单价 × 一份用量（缓存命中与未命中分开计价）；折算不出有限数 → null（未知，不是 0，更不是 NaN）。 */
export function costWithRates(rates: Rates | null, usage: Usage): number | null {
  if (rates == null) return null;
  const miss = Math.max(0, usage.inputTokens - usage.cacheHitTokens);
  const usd = (miss / 1e6) * rates.input + (usage.cacheHitTokens / 1e6) * rates.cacheHit + (usage.outputTokens / 1e6) * rates.output;
  return Number.isFinite(usd) ? usd : null;
}

/** 按 1M 单价折算一份用量的费用；模型没登记价格、单价不可用 → null。要按"先模型名、再登记 id"找的调用方自己用 usableRates + costWithRates。 */
export function costOfUsd(pricing: Pricing | null, modelId: string, usage: Usage): number | null {
  return costWithRates(usableRates(pricing, modelId), usage);
}

/** 未知费用的展示文案——永远不写 $0.00 冒充。 */
export const unknownCostText = '—（未登记价格，未知）';

/** 金额的展示文案（不带 $）：≥ $0.001 保留 4 位小数；更小的按实际位数写（最多 8 位）——$0.00005 不能四舍五入成 $0.0001，
 *  上限设得很小时差的就是一倍（2026-12-26 回环实跑发现）。0 写 0.0000，与既有报告格式一致。 */
export const usdText = (usd: number): string => {
  if (!Number.isFinite(usd)) return '未知';
  if (usd === 0 || Math.abs(usd) >= 0.001) return usd.toFixed(4);
  const s = Number(usd.toFixed(8));
  return s === 0 ? '<0.00000001' : String(s);
};
