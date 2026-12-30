// src/providers.ts — 模型接入层（零依赖）
// 两种提供方：真实模型（OpenAI 兼容聊天接口）与 oracle（参考轨迹回放，零成本）。
// Key 铁律落地：密钥只按变量名在调用时读进程环境——不读任何文件、不落盘、不进日志与错误消息。
// 外部返回的文字（错误说明）进错误消息之前先脱敏：密钥值本身与形似密钥的串都抹掉——有的接口会把密钥回显在报错里。
import { Indeterminate } from './errors.ts';
import { isRec } from './jsonschema.ts';
import { redactSecretShapes } from './secrets.ts';
import { REJECTED_USAGE, type AttemptOutcome, type AttemptPos } from './ledger.ts';
import { guardRefusal, isGuardedFetch, isLoopback, isNetGuardError } from './netguard.ts';
import type { ModelConfig, Provider, ProviderResponse, Rec, RefTurn, SamplingInfo, Usage, WireMessage, WireTool, WireToolCall } from './types.ts';

export { Indeterminate };
export { isLoopback } from './netguard.ts';

export const ORACLE_ID = 'oracle';
/** 瞬时错误的重试次数（不含第一次）——计划里的"最坏尝试数"按它算 */
export const DEFAULT_RETRIES = 2;
/** 单次请求的默认超时（毫秒）。agent 档案 protocol.timeoutMs（照被测 agent 的真实客户端抄）优先于它，命令行 `--timeout` 压过两者；
 *  思考档位高的模型跑多轮用例可能不够——`--timeout` 可调（2026-12-26 深度检查补） */
export const DEFAULT_TIMEOUT_MS = 90_000;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** 服务端把请求拒了、没有跑模型的 4xx：不产生用量——这些失败响应带的是已知的零，不是未知（V1.8-03）。
 *  其中 408 / 429 会重试。5xx 不在此列——请求可能已经跑了半截，用量未知 */
const isRejected = (status: number | undefined): boolean => status != null && status >= 400 && status < 500;
/** 供应商说"没生成完"的收尾原因（它那边的问题：网络中断、系统繁忙……）——不是模型在这份协议下的结果：
 *  按瞬时错误重试，重试完还如此就"未定·provider"。（z.ai 的 network_error；DeepSeek 的 insufficient_system_resource） */
const TRANSIENT_FINISH = new Set(['network_error', 'insufficient_system_resource']);
/** 响应里什么都没有（没正文、没调用、没思考）时，这些收尾原因算模型在这份协议下的真实结果——被输出上限截断、被内容过滤、
 *  上下文超限——由判据去下结论（多半是失败）。其余情况（含正常收尾却什么都没给）是"没测成"，记未定·empty。 */
const EMPTY_IS_RESULT = new Set(['length', 'sensitive', 'content_filter', 'model_context_window_exceeded']);
/** 错误说明最多留这么多字符——只为看出是模型名、参数还是额度的问题，不是抄整页 */
const ERROR_DETAIL_MAX = 300;
/** 接口用 Retry-After 要求等多久，最多等这么久（毫秒）。要求更长的也只等到这里就再试——不然一次运行会被一个限流拖住几分钟；
 *  还是 429 就照常记未定·http，原因里带着接口要求的秒数 */
export const RETRY_AFTER_MAX_MS = 30_000;

/** 解析 Retry-After 响应头：秒数（含小数）或 HTTP 日期 → 建议等待的毫秒数；没有或看不懂 → null（照固定退避走） */
export function parseRetryAfter(raw: string | null, now: number = Date.now()): number | null {
  if (raw == null) return null;
  const text = raw.trim();
  if (text === '') return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0 };
const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheHitTokens', 'reasoningTokens'] as const;

/** 两份用量相加（不改入参）；任一份是未知的，结果也是未知——占位的 0 加不出真实用量 */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (a == null) return b == null ? undefined : { ...b };
  if (b == null) return a;
  const out: Usage = { ...a };
  for (const k of TOKEN_KEYS) out[k] += b[k];
  if (a.unknown === true || b.unknown === true) out.unknown = true;
  return out;
}

const hostOf = (baseUrl: string): string => {
  try { return new URL(baseUrl).host || '（无主机名）'; } catch { return '（端点不是合法 URL）'; }
};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const textOf = (content: unknown): string => (Array.isArray(content)
  ? content.map((p) => (typeof p === 'string' ? p : isRec(p) ? String(p.text ?? '') : '')).join('')
  : String(content ?? ''));

/** 非 2xx 响应的说明：取响应体里最像"错误信息"的那一句（OpenAI 风格的 error.message / error 字符串，或纯文字），
 *  去标签、压空白、限长、抹密钥。只为诊断；读不出就返回空串，不影响状态码与重试判定。 */
async function errorDetail(resp: Response, secret: string | undefined): Promise<string> {
  let raw: string;
  try { raw = await resp.text(); } catch { return ''; }
  let text = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    const m = !isRec(parsed) ? undefined : isRec(parsed.error) ? parsed.error.message : (typeof parsed.error === 'string' ? parsed.error : parsed.message);
    if (typeof m === 'string') text = m;
  } catch { /* 不是 JSON：当纯文字 */ }
  text = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  // 先抹密钥值本身（接口可能原样回显；太短的串不抹，免得把整句话打烂），再抹一切形似密钥的串（包括被接口截半的）
  if (secret != null && secret.length >= 8) text = text.split(secret).join('***');
  text = redactSecretShapes(text);
  return text.length > ERROR_DETAIL_MAX ? `${text.slice(0, ERROR_DETAIL_MAX)}…` : text;
}

/** 一次尝试有了结果：交给记账方（请求流水账 + 预算入账）。每次尝试恰好交一次，成功与任何未定都交。
 *  usage 为 null = 这一次拿不到用量。retryable = 这是一次会重试的失败（预算已尽时记账方可以叫停这次重试） */
export interface AttemptEvent extends AttemptPos { seq: number; outcome: AttemptOutcome; status: number | null; latencyMs: number; usage: Usage | null; message: string; retryable: boolean }

/** 每次真实尝试的记账钩子（executeRun 按轮次闭包提供；自测可以直接给） */
export interface AttemptHooks {
  /** 每一次真实请求（首次与重试）发出之前调用：扣减预算、记流水，返回这次尝试的序号。额度不够就抛"未定·budget" */
  before?: (pos: AttemptPos) => number;
  /** 拿到结果之后调用。返回非空字符串 = 预算已尽、不要重试了，字符串就是中止原因（抛"未定·budget"） */
  after?: (event: AttemptEvent) => string | null | undefined | false;
  /** 退避等待中被叫停、这次重试取消（没有发出去） */
  skipped?: (pos: AttemptPos, code: string) => void;
  /** 运行被叫停：返回原因码，没停返回 null。每一次尝试之前（含重试）与退避等待期间都看 */
  halted?: () => string | null;
}

export interface OpenAiOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  /** 每一次真实请求（含重试）发出之前调用：预算闸在这里扣减，额度不够就抛"未定·budget"（旧写法，等价于 attempts.before） */
  takeBudget?: () => void;
  /** 每次尝试的记账钩子（V1.8） */
  attempts?: AttemptHooks;
  /** 第 attempt 次重试前的退避毫秒数；自测传 0，免得真等 */
  backoffMs?: (attempt: number) => number;
  /** 自测用：替掉真实等待，只记下要等多少毫秒 */
  wait?: (ms: number) => Promise<void>;
}

// 固定退避，不用随机抖动（确定性红线）
const defaultBackoff = (attempt: number): number => 400 * attempt;
/** 退避等待期间隔多久看一眼有没有被叫停 */
const HALT_POLL_MS = 25;

/** 未定原因码 → 流水账的结果码 */
const outcomeOf = (e: Indeterminate): AttemptOutcome => {
  switch (e.code) {
    case 'http': case 'timeout': case 'network': case 'parse': case 'empty': case 'provider': return e.code;
    default: return 'internal';
  }
};

/** 请求体里与采样有关的字段（V1.19）：温度、top_p、种子、思考档位……发出去的照实记进清单，没发的就是供应商的默认值。
 *  不记下来，日后没人说得清某次运行是不是在同一个分布上跑的 */
export const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'seed', 'reasoning_effort', 'thinking', 'presence_penalty', 'frequency_penalty', 'stop'] as const;

/** 某个「模型 × agent」组合实际随请求体发出的采样字段：agent 档案的 requestExtras 压过模型登记的 requestDefaults（与请求体的合并顺序一致） */
export function samplingOf(model: Pick<ModelConfig, 'requestDefaults'> | null | undefined, extraBody: Rec = {}): SamplingInfo {
  const sent: Rec = {};
  for (const key of SAMPLING_KEYS) {
    const v = extraBody[key] ?? model?.requestDefaults?.[key];
    if (v !== undefined) sent[key] = v;
  }
  return { sent, notSent: SAMPLING_KEYS.filter((k) => !(k in sent)) };
}

/** OpenAI 兼容聊天接口（GLM / DeepSeek / Qwen / OpenAI / 本地 Ollama 等）。
 *  thinking 模型回的 reasoning_content 由 loop 逐轮回传，这里原样交出。 */
export function createOpenAiCompat(model: ModelConfig, opts: OpenAiOptions = {}): Provider {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  /** 这次请求会不会真的离开进程：没注入传输层、用的就是全局 fetch 上那一层护栏（netguard.ts）。只有这时才在发出前先看地址 */
  const guardedTransport = opts.fetchImpl == null && isGuardedFetch(fetchImpl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = opts.retries ?? DEFAULT_RETRIES;
  const base = model.baseUrl.replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  const keyName = model.apiKeyEnv != null && model.apiKeyEnv !== '' ? model.apiKeyEnv : null;
  const needsKey = !isLoopback(base);

  // 凭证与配置的检查在扣预算之前：没发出去的请求不消耗预算
  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (keyName != null) {
      const key = env[keyName]; // 值只在这里出现一次，只进请求头
      if (key) headers.Authorization = `Bearer ${key}`;
      else if (needsKey) throw new Indeterminate('missing_env', `未设置环境变量 ${keyName}（${hostOf(base)} 不是回环地址，必须带密钥）`);
    } else if (needsKey) {
      throw new Indeterminate('config', `模型登记缺 apiKeyEnv（${hostOf(base)} 不是回环地址，必须带密钥）`);
    }
    return headers;
  };

  const request = async (headers: Record<string, string>, messages: WireMessage[], tools: WireTool[], maxOutputTokens: number | null, extraBody: Rec = {}): Promise<ProviderResponse & { httpStatus: number }> => {
    const body: Record<string, unknown> = {
      model: model.model,
      messages,
      ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      ...(maxOutputTokens != null ? { max_tokens: maxOutputTokens } : {}),
      ...(model.requestDefaults ?? {}),
      // agent 档案 protocol.requestExtras：被测 agent 的真实客户端随请求体带的字段（旗舰的 response_format: { type: 'text' }）。
      // 排在 requestDefaults 之后——它描述的是"这个 agent 怎么发请求"，比模型登记的默认值更具体
      ...extraBody,
    };
    const signal = AbortSignal.timeout(timeoutMs);
    let resp: Response;
    try {
      resp = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
      // 全局 fetch 那一层的网络护栏拦下的（按理走不到这里——发出之前就先看过了）：请求没发出去，不当成"连不上"去重试
      if (isNetGuardError(e)) throw new Indeterminate('config', e.message);
      const name = e instanceof Error ? e.name : 'Error';
      const causeCode = (e as { cause?: { code?: string } } | null)?.cause?.code;
      throw new Indeterminate(name === 'TimeoutError' ? 'timeout' : 'network', `连不上 ${hostOf(base)}（${causeCode ?? name}）`);
    }
    if (!resp.ok) {
      // 状态码 + 响应体里的错误说明（脱敏后）：真跑时被拒，要能一眼看出是模型名、参数还是额度的问题。
      // 接口用 Retry-After 说明了等多久再重试（限流常见）：记下来，退避至少等这么久
      const detail = await errorDetail(resp, headers.Authorization?.slice(7));
      const retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
      const ask = retryAfterMs == null ? '' : retryAfterMs > RETRY_AFTER_MAX_MS
        ? `（接口要求 ${Math.round(retryAfterMs / 1000)} 秒后重试，这里最多只等 ${RETRY_AFTER_MAX_MS / 1000} 秒）`
        : `（接口要求 ${Math.round(retryAfterMs / 100) / 10} 秒后重试）`;
      throw new Indeterminate('http', `HTTP ${resp.status}${detail !== '' ? `：${detail}` : ''}${ask}`, {
        status: resp.status, ...(retryAfterMs != null ? { retryAfterMs } : {}),
        // 4xx 是被拒、没跑模型：用量是已知的零；5xx 不带用量（未知）
        ...(isRejected(resp.status) ? { usage: REJECTED_USAGE } : {}),
      });
    }
    let parsed: unknown;
    try { parsed = await resp.json(); } catch {
      // 响应头到了、读响应体时才超时：同样是没测成·timeout（会重试），不是"响应不是合法 JSON"
      if (signal.aborted) throw new Indeterminate('timeout', `等 ${hostOf(base)} 的响应体超时（${timeoutMs} ms）`);
      throw new Indeterminate('parse', `${hostOf(base)} 的响应不是合法 JSON`);
    }
    if (!isRec(parsed)) throw new Indeterminate('parse', `${hostOf(base)} 的响应不是对象`);
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    if (!isRec(choice)) throw new Indeterminate('parse', `${hostOf(base)} 的响应没有 choices[0]`);
    const msg = isRec(choice.message) ? choice.message : {};
    const toolCalls: WireToolCall[] = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map((item, i) => {
      const fn = isRec(item) && isRec(item.function) ? item.function : {};
      const argsRaw = fn.arguments ?? '';
      let args: Rec = {};
      let argsParsable = true;
      try {
        const decoded: unknown = typeof argsRaw === 'string' && argsRaw.trim() !== '' ? JSON.parse(argsRaw) : {};
        if (isRec(decoded)) args = decoded;
        else argsParsable = false;
      } catch {
        argsParsable = false;
      }
      // 入参不是合法 JSON：按空入参交给 schema 校验去拒，不在这里猜
      return {
        id: String(item != null && isRec(item) ? item.id ?? `call_${i + 1}` : `call_${i + 1}`),
        name: String(fn.name ?? ''),
        argsRaw: typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw),
        args, argsParsable,
      };
    });
    const content = textOf(msg.content);
    const reasoning = String(msg.reasoning_content ?? '');
    const finishReason = String(choice.finish_reason ?? 'unknown');
    // 接口自报的模型名与指纹（V1.19）：供应商在同一个模型名下静默升级，只有这里看得出来。没报就是 null（与"这个提供方不追踪"区分开）
    const servedModel = typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : null;
    const fpRaw = parsed.system_fingerprint ?? choice.system_fingerprint;
    const systemFingerprint = typeof fpRaw === 'string' && fpRaw !== '' ? fpRaw : null;
    const usageRec = isRec(parsed.usage) ? parsed.usage : null;
    // 用量要可用，prompt_tokens 与 completion_tokens 都得是非负数；缺了或类型不对 → 用量未知（占位 0，带 unknown 标记）。
    // 不拿 0 冒充"没花钱"：否则费用闸算出 $0 永不触发、费用报表写 $0（2026-12-26 深度检查发现）。
    const tok = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const inputTokens = tok(usageRec?.prompt_tokens);
    const outputTokens = tok(usageRec?.completion_tokens);
    const unknown = inputTokens == null || outputTokens == null;
    const details = isRec(usageRec?.prompt_tokens_details) ? usageRec.prompt_tokens_details : {};
    // 缓存命中字段各家命名不一：DeepSeek 用 prompt_cache_hit_tokens，OpenAI 埋在 details 里
    const cacheHit = usageRec?.prompt_cache_hit_tokens ?? details.cached_tokens ?? 0;
    const completionDetails = isRec(usageRec?.completion_tokens_details) ? usageRec.completion_tokens_details : {};
    const reported: Usage = {
      inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0,
      cacheHitTokens: unknown ? 0 : num(cacheHit), reasoningTokens: unknown ? 0 : num(completionDetails.reasoning_tokens),
      ...(unknown ? { unknown: true } : {}),
    };
    // 下面两种"没测成"的响应也已经消耗了 token：把用量带在异常上，循环如实入账，不因为没收尾就当没花
    if (TRANSIENT_FINISH.has(finishReason)) {
      throw new Indeterminate('provider', `${hostOf(base)} 没有完成生成（finish_reason=${finishReason}）`, { retryable: true, usage: reported });
    }
    if (content === '' && toolCalls.length === 0 && reasoning === '' && !EMPTY_IS_RESULT.has(finishReason)) {
      throw new Indeterminate('empty', `${hostOf(base)} 返回了空响应（finish_reason=${finishReason}，但没有正文、没有工具调用，也没有思考内容）`, { usage: reported });
    }
    return { content, reasoning, toolCalls, finishReason, usage: reported, attempts: 1, httpStatus: resp.status, servedModel, systemFingerprint };
  };

  return {
    id: model.id,
    label: `${model.model} @ ${hostOf(base)}`,
    async complete(req) {
      const turn = req.turn ?? 0;
      // 旧的 takeBudget 写法等价于"发出之前扣一下预算"
      const before: AttemptHooks['before'] = opts.attempts?.before ?? (opts.takeBudget != null ? () => { opts.takeBudget?.(); return 0; } : undefined);
      const after = opts.attempts?.after;
      const halted = opts.attempts?.halted;
      let last: Indeterminate | null = null;
      let attempts = 0; // 本轮实际发出去的请求数（含重试）
      let spent = 0;    // 这些请求花掉的耗时
      let spentUsage: Usage | undefined; // 这些请求的用量合计（含没完成的那些尝试已经消耗的 token；拿不到用量的尝试让合计带上未知标记）
      /** 退避等待：叫停一到立刻醒，不再干等。自测换了 wait 就用它（叫停与否在等待前后各看一眼） */
      const backoff = async (ms: number): Promise<void> => {
        if (opts.wait != null) { await opts.wait(ms); return; }
        let wake: (() => void) | null = null;
        const sleeping = new Promise<void>((resolve) => { wake = resolve; });
        const timer = setTimeout(() => wake?.(), ms);
        const poll = setInterval(() => { if (halted?.() != null) wake?.(); }, HALT_POLL_MS);
        try { await sleeping; } finally { clearTimeout(timer); clearInterval(poll); }
      };
      for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
        const headers = buildHeaders(); // 凭证与配置的检查在扣预算之前：没发出去的请求不消耗预算、不记流水
        // 网络护栏同理（V1.8-15）：这一轮只许回环地址时，别的地址在扣预算、记流水之前就拒，也不重试——拦下是确定的。
        // 只对"真的会离开进程"的请求说话：走全局 fetch、且全局 fetch 正是护栏那一层。自测注入的假传输层哪里也不去，不经这一道
        if (guardedTransport) {
          const guarded = guardRefusal(url);
          if (guarded != null) throw new Indeterminate('config', guarded);
        }
        let seq = 0;
        try { seq = before?.({ turn, attempt }) ?? 0; } catch (e) {
          // 预算拦下了这次尝试：此前几次尝试的消耗照样带回去（77/10 不丢）
          if (e instanceof Indeterminate) { e.attempts = attempts; e.latencyMs = spent; if (spentUsage != null) e.usage = spentUsage; }
          throw e;
        }
        attempts += 1;
        const startedAt = Date.now();
        try {
          const resp = await request(headers, req.messages, req.tools, req.maxOutputTokens, req.extraBody ?? {});
          // 成功的这一次也结算：token 与费用按每次尝试入账，循环不再入账
          after?.({ turn, attempt, seq, outcome: 'ok', status: resp.httpStatus, latencyMs: Date.now() - startedAt, usage: resp.usage, message: '', retryable: false });
          const { httpStatus: _httpStatus, ...rest } = resp;
          return { ...rest, usage: addUsage(resp.usage, spentUsage) ?? resp.usage, attempts };
        } catch (e) {
          if (!(e instanceof Indeterminate)) {
            // 程序自身在请求途中出了错：请求已经发出去、结果不明——流水账留下这一笔（发出、结果不明），不让它看起来像没发过
            after?.({ turn, attempt, seq, outcome: 'internal', status: null, latencyMs: Date.now() - startedAt, usage: null, message: e instanceof Error ? `${e.name}: ${e.message}` : String(e), retryable: false });
            throw e;
          }
          last = e;
          const thisUsage = e.usage ?? null; // 这一次尝试自己的用量（下面 e.usage 会被换成合计）
          spent += Date.now() - startedAt;
          // 轮次观察值只合计报了用量的尝试（与 V1.8 之前的报告口径一致：失败请求在费用报表里按 0 计）；
          // 预算闸另算——记账方拿到的是这一次的 usage（null = 拿不到，按未知入账、设了额度就关闸）
          if (thisUsage != null) spentUsage = addUsage(thisUsage, spentUsage);
          e.usage = spentUsage;
          e.attempts = attempts;
          e.latencyMs = spent;
          const transient = e.retryable === true || e.code === 'network' || e.code === 'timeout' || (e.code === 'http' && e.status != null && RETRY_STATUS.has(e.status));
          const retryable = transient && attempt <= retries;
          // 每一次尝试各自结算一次（含带用量的失败：供应商没完成生成报的 77/10 就是在这里入账的）
          const stop = after?.({ turn, attempt, seq, outcome: outcomeOf(e), status: e.status ?? null, latencyMs: Date.now() - startedAt, usage: thisUsage, message: e.message, retryable });
          if (retryable && typeof stop === 'string' && stop !== '') {
            // 预算已尽（token / 费用超限，或拿不到用量守不住上限）：这一次的消耗已经入账，不再发第二次
            throw new Indeterminate('budget', `${stop}（最后一次尝试：${e.code}：${e.message}）`, { attempts, latencyMs: spent, usage: spentUsage });
          }
          if (!retryable) throw e;
          // 退避取固定退避与接口 Retry-After 里较大的那个；接口要求的有上限，免得一次运行被一个限流拖住
          const waitMs = Math.max((opts.backoffMs ?? defaultBackoff)(attempt), Math.min(e.retryAfterMs ?? 0, RETRY_AFTER_MAX_MS));
          await backoff(waitMs);
          // 叫停检查点（V1.8-04）：退避等待期间（或上一次请求在途时）被叫停 → 这次重试取消（没有发出去），标注后带着到此为止的消耗回去。
          // 轮次开始处的检查只管每一轮；重试是这里管——否则 Ctrl+C 之后还要把退避等满、再发一次
          const during = halted?.() ?? null;
          if (during != null) {
            opts.attempts?.skipped?.({ turn, attempt: attempt + 1 }, during);
            throw new Indeterminate(during, `运行被叫停，退避等待中的第 ${attempt + 1} 次尝试取消（此前的轨迹与消耗保留）`, { attempts, latencyMs: spent, usage: spentUsage });
          }
        }
      }
      throw last ?? new Indeterminate('internal', '重试循环异常退出');
    },
  };
}

/**
 * oracle：按参考轨迹逐轮回放。轨迹用完即"未定"——说明参考轨迹比用例需要的轮数短，是用例数据的毛病。
 * exhausted: 'finish' 时轨迹用完视作模型就此收尾（空文本）：变异回放用——弄坏的轨迹本来就可能更短，
 * 让判据对它下真实结论，而不是因为"没测成"被静默跳过。
 * oracle 不发任何请求，也不碰预算。
 */
export function createOracle(reference: { turns: RefTurn[] }, options: { exhausted?: 'error' | 'finish' } = {}): Provider {
  const script = reference.turns;
  let cursor = 0;
  return {
    id: ORACLE_ID,
    label: 'oracle（参考轨迹回放）',
    async complete(): Promise<ProviderResponse> {
      const turn: RefTurn | undefined = script[cursor];
      if (turn == null) {
        if (options.exhausted === 'finish') {
          return { content: '', reasoning: '', toolCalls: [], finishReason: 'stop', usage: ZERO_USAGE, attempts: 0 };
        }
        throw new Indeterminate('oracle_exhausted', `参考轨迹用完：第 ${cursor + 1} 次调用没有预置响应`);
      }
      cursor += 1;
      const calls = Array.isArray(turn.calls) ? turn.calls : [];
      // 真实失败样本（V1.2-07）带着当时的收尾原因与不合法的入参：原样回放，判据才对着当时发生的事下结论
      return {
        content: typeof turn.text === 'string' ? turn.text : '',
        reasoning: '',
        toolCalls: calls.map((c, j) => {
          const argsRaw = typeof c.argsRaw === 'string' ? c.argsRaw : JSON.stringify(c.args ?? {});
          const parsed: Rec | null = c.argsParsable === false ? null : (isRec(c.args) ? structuredClone(c.args) as Rec : {});
          return {
            id: `call_${cursor}_${j + 1}`, name: String(c.name),
            argsRaw, args: parsed ?? {}, argsParsable: parsed != null,
          };
        }),
        finishReason: typeof turn.finishReason === 'string' && turn.finishReason !== '' ? turn.finishReason : calls.length > 0 ? 'tool_calls' : 'stop',
        usage: ZERO_USAGE,
        attempts: 0,
      };
    },
  };
}
