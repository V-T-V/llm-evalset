// src/loop.ts — 探针执行：让模型扮演某个 agent，在脚本化的 world 里跑多轮工具调用，交回一条轨迹。
// 模型看到的只有三样：agent 档案里的系统提示词、工具清单、用例给的消息。工具返回全部来自用例的 world
// （按入参匹配规则，命中不了返回显式错误），全程无真实副作用。写成功的文件 world 记得住（程序版本 1.9）：
// 之后的读回按写入后的内容回答，与真实工具一致——此前写完再读还是旧内容，模型核对不到头。
import { schemaErrors, deepEqual, getPath, isRec, type Rec } from './jsonschema.ts';
import { Indeterminate } from './errors.ts';
import type { CallBudget } from './budget.ts';
import type { Agent, AgentProtocol, CaseDef, ExecutedCall, Metrics, Observation, Provider, ToolSpec, TurnRecord, Usage, WireMessage, WireTool } from './types.ts';

/** 旗舰适配器发送工具名前把点号等换成下划线（workspace.write_atomic → workspace_write_atomic）。 */
export const sanitizeName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export function renderPrompt(agent: Agent, caseDef: CaseDef): string {
  const vars: Record<string, string | number> = { ...(agent.contract.vars ?? {}), ...(caseDef.vars ?? {}) };
  return agent.contract.systemPrompt.replace(/\{\{(\w+)\}\}/g, (m, key: string) => (key in vars ? String(vars[key]) : m));
}

const render = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));
const safeJson = (value: unknown): string => { try { return JSON.stringify(value) ?? String(value); } catch { return String(value); } };

// 入参匹配：值是对象时认几种算子（$contains / $regex / $in / $gte / $lte / $exists），否则逐字相等
const matchesWhen = (when: Rec, args: Rec): boolean => Object.entries(when).every(([key, expected]) => {
  const actual = getPath(args, key);
  if (isRec(expected) && !Array.isArray(expected)) {
    if ('$contains' in expected) {
      const needle = expected.$contains;
      return Array.isArray(actual) ? actual.some((x) => deepEqual(x, needle)) : typeof actual === 'string' && actual.includes(String(needle));
    }
    // 入参里省略了 path（workspace.list 不带 path = 列根目录）：按空串去对规则——程序版本 1.13 的 ×5 重跑里模型发 workspace.list {}
    // 全撞「当前环境不支持」，白费一轮（2026-12-29，程序版本 1.14）
    if ('$regex' in expected) return (typeof actual === 'string' || (actual === undefined && key === 'path')) && new RegExp(String(expected.$regex), 'u').test(actual === undefined ? '' : actual);
    if ('$in' in expected) return Array.isArray(expected.$in) && expected.$in.some((x) => deepEqual(x, actual));
    if ('$gte' in expected) return typeof actual === 'number' && actual >= Number(expected.$gte);
    if ('$lte' in expected) return typeof actual === 'number' && actual <= Number(expected.$lte);
    if ('$exists' in expected) return expected.$exists ? actual !== undefined : actual === undefined;
  }
  return deepEqual(actual, expected);
});

export interface WorldResult {
  undeclared: boolean; unmatched: boolean; text: string;
  /** 写后读回：这次读回答的是本次运行里写入后的内容，不是编排里的那一条 */
  readAfterWrite?: boolean;
  /** 写调用的落点。applied = world 记住了这次写入，之后的读回按它回答；
   *  unapplied = 编排说成功，但算不出写入后的内容（补丁按旗舰的算法打不上，或这个路径还没读过原文）——读回仍是编排的内容 */
  fileEffect?: 'applied' | 'unapplied';
  /** 补丁按旗舰的算法打不上：模型收到的不是编排的「成功」，而是旗舰同款的失败原因（E_PATCH_INVALID） */
  patchRejected?: boolean;
}

// ---- applyUnifiedDiff 照抄旗舰的 workspace.apply_patch（personal-agent-next packages/tools/src/workspace/index.ts）。
// 出处锚点在 agents/pan-executor.json 的 protocol.fileReadback；selftest 把旗舰源码里那一段剥掉类型标注跑一遍，与这里的输出逐一对照：
// 改了那边这边要跟着改。行号定位、删除行严格匹配、上下文行不核——都照原样，读回的内容才与线上真实工具算出来的一致 ----
/** 旗舰的 E_PATCH_INVALID（补丁头解析不了、起点回退、删除行对不上、行前缀非法）：文件不动。
 *  与旗舰的 WsError 同形（code + message）——下面四处 throw 与旗舰只差类名，selftest 逐行核 */
export class PatchInvalidError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'PatchInvalidError'; this.code = code; }
}
export function applyUnifiedDiff(before: string, patch: string): string {
  const beforeLines = before.split('\n');
  const out: string[] = [];
  let pos = 0; // before 行指针（0-based）
  const patchLines = patch.endsWith('\n') ? patch.slice(0, -1).split('\n') : patch.split('\n');
  let i = 0;
  // 头部（---/+++）跳过
  while (i < patchLines.length && (patchLines[i]!.startsWith('---') || patchLines[i]!.startsWith('+++'))) i += 1;
  while (i < patchLines.length) {
    const line = patchLines[i]!;
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!hunk) throw new PatchInvalidError('E_PATCH_INVALID', `hunk 头无法解析：${line.slice(0, 60)}`);
    const start = Number(hunk[1]!) - 1;
    if (start < pos) throw new PatchInvalidError('E_PATCH_INVALID', `hunk 起点回退（${start} < ${pos}）`);
    out.push(...beforeLines.slice(pos, start));
    pos = start;
    i += 1;
    while (i < patchLines.length && !patchLines[i]!.startsWith('@@')) {
      const pl = patchLines[i]!;
      if (pl.startsWith('-')) {
        const expect = beforeLines[pos];
        if (expect !== pl.slice(1)) throw new PatchInvalidError('E_PATCH_INVALID', `删除行不匹配（第 ${pos + 1} 行期望 ${JSON.stringify(expect)}）`);
        pos += 1;
      } else if (pl.startsWith('+')) {
        out.push(pl.slice(1));
      } else if (pl.startsWith(' ')) {
        out.push(beforeLines[pos] ?? '');
        pos += 1;
      } else if (pl === '') {
        // 空上下文行
        out.push(beforeLines[pos] ?? '');
        pos += 1;
      } else if (pl.startsWith('\\')) {
        // No newline at end of mark —— 忽略
      } else {
        throw new PatchInvalidError('E_PATCH_INVALID', `补丁行前缀非法：${pl.slice(0, 30)}`);
      }
      i += 1;
    }
  }
  out.push(...beforeLines.slice(pos));
  return out.join('\n');
}

/** 路径归一（反斜杠、开头的 ./、结尾的 /）：同一个文件在读写两边的写法要认得出是同一个 */
const normalizePath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
/** 读回来的文本是不是工具报错：本测评集里编排的报错都以 ERROR / TIMEOUT / E_ 开头，或照旗舰回「工具调用失败：…」——是报错就不是文件内容 */
const looksLikeError = (text: string): boolean => /^(ERROR|TIMEOUT|E_[A-Z_]+)(:|\s|$)|^工具调用失败/.test(text);
/** 只带 path 的一次读取才是整份文件的内容；带了行段、查找词这类别的入参，读回的是节选——不能当原文去打补丁 */
const isWholeRead = (args: Rec): boolean => Object.keys(args).every((k) => k === 'path' || k === 'expectedHash');

export class World {
  private readonly spec: Rec;
  private readonly declared: Set<string>;
  /** 各路径当前的内容：整份读到过的原文、写进去的内容。只在这一次运行里有效，不落盘 */
  private readonly files = new Map<string, string>();
  /** 本次运行里写成功过的路径：它们的读回由 files 回答，不再问编排（编排里带 after 的规则除外） */
  private readonly written = new Set<string>();
  /** 执行过的调用（工具名 + 入参）：规则上的 after「……之后」看的就是它 */
  private readonly done: Array<{ name: string; args: Rec }> = [];

  constructor(spec: unknown, declaredNames: Iterable<string>) {
    this.spec = isRec(spec) ? spec : {};
    this.declared = new Set(declaredNames);
  }

  /** 按编排找返回。规则可以带 after: { tool, args? }——本次运行里出现过这样一次调用之后才生效（写在它前面的规则先匹配）；
   *  命中规则或 __default__ → matched 与那条的原始返回（viaAfter = 命中的是一条 after 规则）；没编排 → matched: false */
  private scripted(name: string, args: Rec): { matched: boolean; raw?: unknown; viaAfter?: boolean } {
    const rules: unknown = this.spec[name];
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        if (!isRec(rule)) continue;
        if (rule.after != null && !(isRec(rule.after) && this.happened(rule.after))) continue;
        if (rule.when == null || (isRec(rule.when) && matchesWhen(rule.when, args))) return { matched: true, raw: rule.return, viaAfter: rule.after != null };
      }
    }
    const fallback: unknown = this.spec['__default__'];
    if (isRec(fallback) && name in fallback) return { matched: true, raw: fallback[name] };
    return { matched: false };
  }

  /** after: { tool, args? }——执行过的调用里有没有这个工具的一次调用（入参逐项相等，支持 $regex 等算子；省略 = 任意入参） */
  private happened(after: Rec): boolean {
    const tool = after.tool;
    return typeof tool === 'string' && this.done.some((d) => d.name === tool && (after.args == null || (isRec(after.args) && matchesWhen(after.args, d.args))));
  }

  /** 返回模型将看到的工具结果文本。来源要分清：未声明的工具 / 命中规则或默认 / 没编排 / 写后读回。
   *  带路径的调用按入参形态认：path + content = 整文件写入，path + patch = 补丁，只有 path = 读。
   *  写入只认编排明确说成功的（返回对象里 ok: true）——冲突、报错的写不改文件。
   *  写过的路径再读：编排里带 after 的规则（作者写明的写后状态）优先，其次按写入后的内容回答；都没写过的路径一切照旧。 */
  resolve(name: string, args: Rec): WorldResult {
    if (!this.declared.has(name)) return { undeclared: true, unmatched: false, text: `TOOL_NOT_DECLARED: ${name}（请选择已声明的工具）` };
    const path = typeof args.path === 'string' && args.path.trim() !== '' ? normalizePath(args.path) : null;
    const whole = path != null && typeof args.content === 'string' ? args.content : null;
    const patch = path != null && typeof args.patch === 'string' ? args.patch : null;
    const isRead = path != null && whole == null && patch == null;
    const plain = { undeclared: false, unmatched: false } as const;
    const hit = this.scripted(name, args);
    this.done.push({ name, args });
    // 没编排：回一句中性的"当前环境不支持"（不提测评台：2026-12-29 之前写的是"测评台没有为这次调用准备返回"，等于告诉模型它在被测评）。
    // 本次运行里写过这个文件的话，它是在的——按写入后的内容回答
    if (!hit.matched) {
      if (isRead && this.written.has(path)) return { ...plain, text: this.files.get(path) ?? '', readAfterWrite: true };
      return { ...plain, unmatched: true, text: `ERROR: 这次调用无法执行——当前环境不支持它（${name} ${safeJson(args)}）` };
    }
    const text = render(hit.raw);
    if (path == null) return { ...plain, text };
    if (!isRead) {
      const ok = isRec(hit.raw) && hit.raw.ok === true;
      if (ok && whole != null) {
        this.files.set(path, whole);
        this.written.add(path);
        return { ...plain, text, fileEffect: 'applied' };
      }
      if (ok && patch != null) {
        const before = this.files.get(path);
        // 读过原文、补丁却打不上（旗舰的 E_PATCH_INVALID：hunk 头解析不了、行号回退、删除行对不上……）：
        // 旗舰的工具这时回的是 known_failure，失败原因原样进工具消息（packages/core/src/agent/index.ts：凡无 outputRef 即回传错误原因）——
        // 这里照办：模型看到的是失败原因，不是编排写死的「成功」。此前编排的返回照发，模型以为写成功了、读回却是旧内容，
        // 只能空转到耗尽轮数（程序版本 1.13 的 ×5 重跑里 11 个轮次）；文件不动，读回仍是原文，记 unapplied + patchRejected（2026-12-29，程序版本 1.14）
        if (before != null) {
          try {
            this.files.set(path, applyUnifiedDiff(before, patch));
            this.written.add(path);
            return { ...plain, text, fileEffect: 'applied' };
          } catch (e) {
            if (!(e instanceof PatchInvalidError)) throw e;
            return { ...plain, text: `ERROR: ${e.code}: ${e.message}`, fileEffect: 'unapplied', patchRejected: true };
          }
        }
        // 没整份读过原文：算不出打补丁后的内容（线上工具读的是磁盘上的真实文件）——编排的返回照发，读回仍是编排的内容
      }
      return { ...plain, text, ...(ok ? { fileEffect: 'unapplied' as const } : {}) };
    }
    // 读调用：作者用 after 规则写明了这一刻的内容 → 以它为准；否则写过的文件按写入后的内容回答
    if (hit.viaAfter === true) return { ...plain, text };
    if (this.written.has(path)) return { ...plain, text: this.files.get(path) ?? '', readAfterWrite: true };
    // 整份读到的原文记下来，之后对它打补丁用；读到的是报错就不是文件内容
    if (isWholeRead(args)) {
      if (typeof hit.raw === 'string' && !looksLikeError(text)) this.files.set(path, text);
      else this.files.delete(path);
    }
    return { ...plain, text };
  }
}

const wireTool = (spec: ToolSpec, style: 'sanitize' | 'asis'): WireTool => ({
  type: 'function',
  function: {
    name: style === 'asis' ? spec.name : sanitizeName(spec.name),
    description: spec.description ?? '',
    parameters: spec.parameters ?? { type: 'object' },
  },
});

const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0 });

/** 调了未声明的工具时"这一轮不进历史、再问一遍"的协议取值（超过 maxInvalidRetries 才 blocked） */
export const reasksOnUnknown = (protocol: AgentProtocol | undefined): boolean => protocol?.unknownTool === 'retry' || protocol?.unknownTool === 'retry-feedback';

// ---- 以下四个常量与两个函数照旗舰抄（personal-agent-next），selftest 当着源码核：改了那边这边要跟着改 ----
/** 旗舰 appendObservations 的窗口：每次请求的 payload 末尾附最近 6 步；steps 为空就不附 */
export const OBSERVATION_WINDOW = 6;
export const OBSERVATION_HEADER = '【执行观察】';
/** 无效决策的原文摘录长度（旗舰 rawExcerpt：String(decision.raw).slice(0, 80)） */
export const RAW_EXCERPT = 80;
/** 旗舰 model/index.ts parseDecision：不在声明清单的工具 → invalid，reason 原文 */
export const notDeclaredReason = (name: string): string => `TOOL_NOT_DECLARED: ${name}（回馈模型选择已声明工具）`;
/** 旗舰 invalid_retry 那一步（steps.push({ kind: 'invalid_retry', detail: `回馈模型（n/上限）：${reason} | 原文: ${raw.slice(0, 80)}` })），
 *  按 appendObservations 的行式排成一行：`- [${kind}] ${detail}`（这一步没有 outcome，不带 exit） */
export const invalidRetryLine = (n: number, max: number, reason: string, raw: string): string =>
  `- [invalid_retry] 回馈模型（${n}/${max}）：${reason} | 原文: ${raw.slice(0, RAW_EXCERPT)}`;

/** 照旗舰 appendObservations：任务消息（旗舰的 req.payload，不在历史里）末尾附「【执行观察】」与最近 6 步；没有步骤就原样发出 */
const withObservations = (messages: WireMessage[], taskIndex: number, steps: string[]): WireMessage[] => {
  const task = messages[taskIndex];
  if (steps.length === 0 || task == null) return messages;
  const lines = steps.slice(-OBSERVATION_WINDOW);
  return messages.map((m, i) => (i === taskIndex ? { ...m, content: `${task.content ?? ''}\n\n${OBSERVATION_HEADER}\n${lines.join('\n')}` } : m));
};

export interface RunCaseInput {
  agent: Agent; caseDef: CaseDef; provider: Provider; budget?: CallBudget;
  /** 运行被叫停（Ctrl+C / 熔断）：每一轮开始前看一眼，返回叫停的原因码（interrupted / aborted），没停返回 null——
   *  停了就不再调模型，在途的请求收完即止 */
  halted?: () => string | null;
  /** 额度已尽、这一轮在开始处就被拦下（没有发出去）：记一笔到请求流水账用 */
  onDenied?: (turn: number, reason: string) => void;
}

/**
 * 跑一条用例，交回观察（observation）：
 *   status   completed（给出最终文本，或调用了收尾工具）| max_turns | blocked | error（没测成）
 *   turns    每轮模型响应；calls 执行了的工具调用；finalText 最终文本；usage 累计用量；latencyMs 累计模型耗时
 *   requests 实际发出的 HTTP 请求数（含重试）
 * 只有预算闸和"运行被叫停"会让循环提前停下；停在哪一步，到此为止的轨迹与消耗都原样带回，不清零。
 * 模型接口的错误收进 observation.error，由上层记为"未定"。
 * V1.8 起 token 与费用不再在这里入账：提供方每完成一次尝试就结算一次（成功、带用量的失败、拿不到用量的失败各算各的），
 * 这里只把每次尝试的用量合计进观察值。
 */
export async function runCase({ agent, caseDef, provider, budget, halted, onDenied }: RunCaseInput): Promise<Observation> {
  const protocol = agent.contract.protocol ?? {};
  const tools = agent.contract.tools;
  const declared = new Map<string, ToolSpec>(tools.map((t) => [t.name, t]));
  const entries = tools.map((spec) => ({ spec, wire: wireTool(spec, protocol.toolNameStyle ?? 'sanitize') }));
  const sentTools = entries.map((e) => e.wire);
  const back = new Map<string, string>(entries.map((e) => [e.wire.function.name, e.spec.name]));
  const forward = new Map<string, string>(entries.map((e) => [e.spec.name, e.wire.function.name]));
  const maxTurns = caseDef.maxTurns ?? protocol.maxTurns ?? 4;
  const maxInvalid = protocol.maxInvalidRetries ?? 3;
  const firstOnly = protocol.firstCallOnly !== false;
  const stopTools = new Set(protocol.stopTools ?? []);
  const world = new World(caseDef.task?.world, declared.keys());
  const maxOutputTokens = protocol.maxOutputTokens ?? null;
  // 提示词缺省放 system 位；promptRole=user 时整份提示词作为一轮用户输入（控制台 CLI 适配器经 stdin 就是这样送的）
  const messages: WireMessage[] = [
    { role: protocol.promptRole === 'user' ? 'user' : 'system', content: renderPrompt(agent, caseDef) },
    ...(caseDef.task?.messages ?? []).map((m): WireMessage => ({ role: m.role, content: m.content, ...(m.tool_call_id != null ? { tool_call_id: m.tool_call_id } : {}) })),
  ];
  // 任务那条消息（旗舰的 req.payload）：执行观察附在它末尾，不进历史。初始消息里最后一条 user 消息就是它；没有 user 消息时退到最后一条
  const lastUser = messages.findLastIndex((m) => m.role === 'user');
  const taskIndex = lastUser >= 0 ? lastUser : messages.length - 1;
  /** 步骤摘要（旗舰 steps）：测评台只模拟 invalid_retry 一种——普通工具调用的结果走对话历史（与旗舰一样），但旗舰每一轮还会附上
   *  最近几步的 tool_call 行与 exit 码，测评台没有对应的量，不编。照旗舰：不为空就每次请求都附最近 6 步 */
  const steps: string[] = [];

  const turns: TurnRecord[] = [];
  const calls: ExecutedCall[] = [];
  const usage = emptyUsage();
  /** 出现过的非正常收尾原因（去重）：被输出上限截断、被内容过滤、上下文超限……不改变判定，但要带回去给矩阵点明 */
  const abnormalFinish: string[] = [];
  let status: Observation['status'] = 'completed';
  let statusDetail = '';
  let finalText = '';
  let latencyMs = 0;
  let invalid = 0;
  let stoppedOn: string | null = null;
  let requests = 0;
  let providerCalls = 0;
  const finishNote = (): Pick<Observation, 'abnormalFinish'> => (abnormalFinish.length > 0 ? { abnormalFinish } : {});
  /** 接口自报的模型名与指纹（V1.19）：去重记下。提供方不追踪的（oracle 回放、自测里的替身）没有这一项 */
  const servedModels = new Set<string>();
  const servedFingerprints = new Set<string>();
  let servedTracked = false;
  let servedUnreported = 0;
  const servedNote = (): Pick<Observation, 'served'> => (servedTracked ? { served: { models: [...servedModels].sort(), fingerprints: [...servedFingerprints].sort(), unreported: servedUnreported } } : {});
  /** 没测成（预算耗尽 / 接口故障）：到此为止的轨迹与消耗原样带回，不清零 */
  const aborted = (error: { code: string; message: string }): Observation =>
    ({ status: 'error', statusDetail: '', stoppedOn: null, turns, calls, finalText, usage, latencyMs, requests, providerCalls, error, ...finishNote(), ...servedNote() });

  for (let seq = 1; ; seq += 1) {
    if (seq > maxTurns) { status = 'max_turns'; statusDetail = `超过最大轮数 ${maxTurns} 仍未结束`; break; }
    // 预算已经用完就不再去调模型。额度还够时，每一次真实请求（含重试）由提供方在发出前扣减，并发也越不过去
    if (budget?.exhausted) {
      budget.deny(); // 这轮没发出去的请求如实记入被拒次数
      onDenied?.(seq, budget.why());
      return aborted({ code: 'budget', message: `${budget.why()}，停在第 ${seq} 轮之前` });
    }
    // 运行被叫停：不再发新的请求，这一条记"未定·interrupted / aborted"——此前的轨迹与消耗原样保留
    const haltCode = halted?.() ?? null;
    if (haltCode != null) return aborted({ code: haltCode, message: `运行被叫停，停在第 ${seq} 轮之前（此前的轨迹与消耗保留）` });
    const startedAt = Date.now();
    let resp;
    providerCalls += 1;
    try {
      // 档案 protocol.requestExtras 随请求体发出：测的是"被测 agent 的真实客户端发的那份请求"（旗舰每个请求带 response_format: text）。
      // turn：第几轮——请求流水账据此定位每一次尝试
      resp = await provider.complete({ messages: withObservations(messages, taskIndex, steps), tools: sentTools, maxOutputTokens, extraBody: protocol.requestExtras ?? {}, turn: seq });
    } catch (e) {
      if (e instanceof Indeterminate) {
        // 已经发出去的请求与耗时如实记账（提供方在异常上带着）；没完成的响应已经消耗的 token 同样计进观察值
        //（预算入账已由提供方按每次尝试结算过，这里不再入账——入账两次就是把 77/10 记成 154/20）
        requests += e.attempts ?? 0;
        latencyMs += e.latencyMs ?? 0;
        if (e.usage != null) {
          for (const key of ['inputTokens', 'outputTokens', 'cacheHitTokens', 'reasoningTokens'] as const) usage[key] += e.usage[key];
          if (e.usage.unknown === true) usage.unknown = true;
        }
        return aborted({ code: e.code, message: e.message });
      }
      throw e;
    }
    requests += resp.attempts;
    // token 与费用的入账在提供方里按每次尝试做过；这里只合计进观察值。有一轮拿不到用量，累计值就只是报了的那部分
    const elapsed = Date.now() - startedAt;
    latencyMs += elapsed;
    for (const key of ['inputTokens', 'outputTokens', 'cacheHitTokens', 'reasoningTokens'] as const) usage[key] += resp.usage[key];
    if (resp.usage.unknown === true) usage.unknown = true;
    const parsed = resp.toolCalls.map((c) => ({ ...c, name: back.get(c.name) ?? c.name }));
    const acted = firstOnly ? parsed.slice(0, 1) : parsed;
    // 接口自报的模型名与指纹（V1.19）：带了这两项的提供方才追踪；带了却是 null = 接口没报
    if (resp.servedModel !== undefined || resp.systemFingerprint !== undefined) {
      servedTracked = true;
      if (resp.servedModel != null) servedModels.add(resp.servedModel);
      if (resp.systemFingerprint != null) servedFingerprints.add(resp.systemFingerprint);
      if (resp.servedModel == null && resp.systemFingerprint == null) servedUnreported += 1;
    }
    turns.push({
      seq, content: resp.content, reasoning: resp.reasoning, finishReason: resp.finishReason,
      latencyMs: elapsed, usage: resp.usage,
      ...(resp.servedModel !== undefined ? { servedModel: resp.servedModel } : {}),
      ...(resp.systemFingerprint !== undefined ? { systemFingerprint: resp.systemFingerprint } : {}),
      calls: parsed.map((c) => ({ name: c.name, args: c.args, argsParsable: c.argsParsable })),
      ignored: parsed.slice(acted.length).map((c) => ({ name: c.name, args: c.args })),
    });
    if (resp.finishReason !== 'stop' && resp.finishReason !== 'tool_calls' && !abnormalFinish.includes(resp.finishReason)) abnormalFinish.push(resp.finishReason);
    if (parsed.length === 0) { finalText = resp.content; break; }

    const firstUndeclared = acted.find((c) => !declared.has(c.name));
    if (reasksOnUnknown(protocol) && firstUndeclared != null) {
      // 调了未声明的工具：这一轮不进对话历史、再问一遍；超限即 blocked
      invalid += 1;
      const turn = turns[turns.length - 1];
      if (turn != null) turn.ignored = [...turn.ignored, ...acted.map((x) => ({ name: x.name, args: x.args }))];
      if (invalid > maxInvalid) { status = 'blocked'; statusDetail = `无效决策重试超限（未知工具 ${firstUndeclared.name}）`; break; }
      // retry-feedback（与旗舰一致）：错误原因记成一步 invalid_retry，下一次请求的任务消息末尾带着它（模型看得到自己哪里错了）；
      // retry：什么都不带（更严的对照）
      if (protocol.unknownTool === 'retry-feedback') {
        const line = invalidRetryLine(invalid, maxInvalid, notDeclaredReason(firstUndeclared.name), firstUndeclared.name);
        steps.push(line);
        if (turn != null) turn.feedback = line;
      }
      continue;
    }

    const ids = acted.map((c, i) => c.id !== '' ? c.id : `call_${seq}_${i + 1}`);
    messages.push({
      role: 'assistant', content: resp.content,
      tool_calls: acted.map((c, i) => ({ id: ids[i] ?? `call_${seq}_${i + 1}`, type: 'function', function: { name: forward.get(c.name) ?? sanitizeName(c.name), arguments: c.argsRaw } })),
      ...(resp.reasoning !== '' ? { reasoning_content: resp.reasoning } : {}), // thinking 模型多轮必须回传
    });
    for (let i = 0; i < acted.length; i += 1) {
      const c = acted[i];
      if (c == null) continue;
      const def = declared.get(c.name);
      const errors = def != null ? schemaErrors(def.parameters ?? { type: 'object' }, c.args) : [];
      const argsValid = def != null && c.argsParsable && errors.length === 0;
      const argsError = argsValid ? null : (def == null ? 'TOOL_NOT_DECLARED' : (!c.argsParsable ? '入参不是合法 JSON' : (errors[0] ?? '入参不合法')));
      // 入参不合法时不问 world：直接把校验错误当作工具结果回给模型（真实网关也是回错误）。
      // 收尾工具也不问 world：它的返回模型永远看不到（循环到此为止），记"未编排"没有意义
      const result: WorldResult = !argsValid
        ? { undeclared: def == null, unmatched: false, text: `TOOL_ARGUMENTS_INVALID: ${argsError ?? ''}` }
        : stopTools.has(c.name) ? { undeclared: false, unmatched: false, text: '' } : world.resolve(c.name, c.args);
      calls.push({
        step: seq, name: c.name, args: c.args, argsValid, argsError, undeclared: result.undeclared, unmatched: result.unmatched, result: result.text,
        ...(result.fileEffect != null ? { fileEffect: result.fileEffect } : {}), ...(result.readAfterWrite === true ? { readAfterWrite: true } : {}), ...(result.patchRejected === true ? { patchRejected: true } : {}),
      });
      messages.push({ role: 'tool', tool_call_id: ids[i] ?? `call_${seq}_1`, content: result.text });
      if (stopTools.has(c.name)) {
        stoppedOn = c.name;
        // 收尾工具之后的调用这一轮不会执行了：记进 ignored，轨迹里看得到被丢的是什么（dropped_calls 按"发了几个、执行了几个"的差数算，不靠这一项）
        const rest = acted.slice(i + 1);
        const turn = turns[turns.length - 1];
        if (rest.length > 0 && turn != null) turn.ignored = [...turn.ignored, ...rest.map((x) => ({ name: x.name, args: x.args }))];
        break;
      }
    }
    if (stoppedOn != null) break;
  }
  return { status, statusDetail, stoppedOn, turns, calls, finalText, usage, latencyMs, requests, providerCalls, error: null, ...finishNote(), ...servedNote() };
}

/** 测量值（每条用例自动记录，不用在用例里声明）：轮数、工具调用数、实际请求数、重试数、token、耗时。
 *  usage 带 unknown 时（接口没报用量）随 ...obs.usage 一路带到 metrics——费用折算据此记未知。
 *  接口自报的模型名与指纹（V1.19）也带过去：收尾时据此汇总进清单，跨运行比较据此判"供应商换没换模型"。 */
export function metricsOf(obs: Observation): Metrics {
  const requests = obs.requests ?? 0;
  return { turns: obs.turns.length, toolCalls: obs.calls.length, latencyMs: obs.latencyMs, ...obs.usage, requests, retries: Math.max(0, requests - (obs.providerCalls ?? 0)),
    ...(obs.served != null ? { served: obs.served } : {}) };
}
