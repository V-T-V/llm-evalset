// src/errors.ts — "未定"：这次没测成，不是通过也不是失败（缺凭证、接口故障、超时、预算闸、参考轨迹用完、空响应）。
// 未定永不计入通过率——"没测成"不得伪装成"通过"。
import type { Usage } from './types.ts';

export class Indeterminate extends Error {
  override name = 'Indeterminate';
  code: string;
  /** HTTP 状态码（code 为 http 时） */
  status?: number;
  /** 这次失败之前，本轮实际发出的请求数与花掉的耗时——预算耗尽或接口故障时，已经发生的消耗要如实记账 */
  attempts?: number;
  latencyMs?: number;
  /** 按瞬时错误重试（供应商侧没完成生成这类：不是 HTTP 状态码能表达的瞬时故障） */
  retryable?: boolean;
  /** 这些请求已经消耗的 token（供应商回了响应但没完成生成 / 空响应时带：花了的就是花了，要入账） */
  usage?: Usage;
  /** 接口在 Retry-After 里要求等多久再重试（毫秒；HTTP 状态码错误时带）。退避取它与固定退避里较大的那个，且有上限 */
  retryAfterMs?: number;

  constructor(code: string, message: string, extra: { status?: number; attempts?: number; latencyMs?: number; retryable?: boolean; usage?: Usage; retryAfterMs?: number } = {}) {
    super(message);
    this.code = code;
    if (extra.status != null) this.status = extra.status;
    if (extra.attempts != null) this.attempts = extra.attempts;
    if (extra.latencyMs != null) this.latencyMs = extra.latencyMs;
    if (extra.retryable != null) this.retryable = extra.retryable;
    if (extra.usage != null) this.usage = extra.usage;
    if (extra.retryAfterMs != null) this.retryAfterMs = extra.retryAfterMs;
  }
}
