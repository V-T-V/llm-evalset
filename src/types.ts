// src/types.ts — 数据形状的唯一出处。磁盘上的 JSON 读进来是 unknown，经 schema.ts 校验通过后才断言成这些类型。

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Rec = Record<string, unknown>;

// ---------- agent 档案 ----------

export interface ToolSpec {
  name: string;
  description?: string;
  parameters?: Rec;
}

/** 模型与循环打交道的协议细节——照被测 agent 的真实循环抄。 */
export interface AgentProtocol {
  maxTurns?: number;
  maxOutputTokens?: number | null;
  /** 每轮只执行第一个工具调用（ flagship 循环如此）；false = 全部执行 */
  firstCallOnly?: boolean;
  /** 调了未声明的工具：
   *  - retry-feedback = 与旗舰一致：这一轮不进对话历史、再问一遍，下一次请求的任务消息末尾附一段「【执行观察】」，其中一行是
   *    `[invalid_retry] 回馈模型（n/上限）：TOOL_NOT_DECLARED: <名>（回馈模型选择已声明工具） | 原文: <名>`（旗舰 agent/index.ts 的
   *    invalid_retry 步 + appendObservations）；超过 maxInvalidRetries 才 blocked
   *  - retry = 同样不进历史、再问一遍，但不带任何错误原因（比真实客户端更严的对照）
   *  - feedback = 把错误当作工具结果回给模型 */
  unknownTool?: 'retry' | 'retry-feedback' | 'feedback';
  /** 调到这些工具即收尾（如 propose_completion） */
  stopTools?: string[];
  /** 发送前把工具名里的点号等换成下划线（旗舰适配器如此） */
  toolNameStyle?: 'sanitize' | 'asis';
  maxInvalidRetries?: number;
  /** 提示词以什么角色发出：system（缺省）| user（整份提示词作为一轮用户输入——控制台 CLI 适配器经 stdin 就是这样送的） */
  promptRole?: 'system' | 'user';
  /** 随请求体一并发出的字段——照被测 agent 的真实客户端抄（旗舰每个请求都带 response_format: { type: 'text' }）。
   *  合入顺序：模型登记的 requestDefaults 先、这里后。不能覆盖 model / messages / tools / tool_choice / max_tokens / stream
   *  （那几项由档案其余部分与循环决定，形态校验会拒）。 */
  requestExtras?: Rec;
  /** 这个 agent 的单次请求默认超时（毫秒）——照真实客户端抄（旗舰 MODEL_TURN_TIMEOUT_MS = 120 秒）；命令行 --timeout 优先 */
  timeoutMs?: number;
  /** 工具对文件状态的作用（V1.23）：工具名 → read / list / write / patch / delete / move / shell / none，显式登记；
   *  没登记的一律当 none（不动文件状态）。此前世界按入参形态猜（只有 path 就当读取），delete_file(path) 被当成读。
   *  登记要与工具的参数对得上（带 path / content / patch 的工具必须登记；write 的工具得有 content，patch 的得有 patch）——schema 核 */
  fileOps?: Record<string, FileOp>;
}

/** 工具对文件状态的作用（V1.23）：read 整份读 / list 列目录 / write 整份写 / patch 补丁 / delete 删 / move 移动 / shell 可能改任何文件的命令 / none 不碰文件 */
export type FileOp = 'read' | 'list' | 'write' | 'patch' | 'delete' | 'move' | 'shell' | 'none';
/** 一次改动文件的调用实际做成了什么（V1.23）：applied = 世界改了状态；failed = 没改成（没编排 / 编排回失败 / 补丁打不上）；
 *  unverified = 编排说成功、世界算不出（这个路径没有整份内容可比对） */
export type OpOutcome = 'applied' | 'failed' | 'unverified';

/** 源头锚点：从含 start 的那一行到其后第一个含 end 的行。drift 据此发现"提示词在源头改了"。 */
export interface ProvenanceAnchor {
  what: string;
  /** 这一段是档案里哪个字段的出处（contract.systemPrompt / contract.vars / contract.tools / protocol.<字段名>）。
   *  取材于真实 agent 的档案：提示词、工具、抄来的协议字面量（maxOutputTokens / maxInvalidRetries / timeoutMs / requestExtras）
   *  都必须有带 of 的锚点；drift 还会当着源码核一遍抄来的值对不对得上。
   *  循环行为类字段（firstCallOnly / unknownTool / stopTools / toolNameStyle / promptRole，V1.8-12）在源码里没有同名的字面量——
   *  锚点要另给 evidence：一段正则，出处那一段里必须找得到它，才算是"这个行为在真实客户端里核实过"。 */
  of?: string;
  file: string;
  start: string;
  end?: string;
  /** 只给循环行为类字段用：出处那一段里必须命中的一段正则（证明这个协议行为真实存在） */
  evidence?: string;
  sha256?: string;
  snapshotAt?: string;
}

/** 循环行为类的协议字段：值不是数字，核对办法是"出处那一段里有 evidence 命中" */
export type TracedProtocolField = 'firstCallOnly' | 'unknownTool' | 'stopTools' | 'toolNameStyle' | 'promptRole';

export interface Agent {
  id: string;
  name: string;
  project?: string;
  summary?: string;
  /** 自己编写的档案（不取材于真实 agent） */
  synthetic?: boolean;
  contract: {
    /** 可含 {{占位符}}，取值来自 contract.vars 与用例 vars 的合并 */
    systemPrompt: string;
    tools: ToolSpec[];
    vars?: Record<string, string | number>;
    /** 每条用例必须自己给的占位符（如 taskText）——没有合理的全局默认值，漏了就是空任务 */
    requiredVars?: string[];
    protocol?: AgentProtocol;
  };
  provenance: ProvenanceAnchor[];
  /** 口径备注：字符串或数组 */
  notes?: string | string[];
  /** 这个 agent 的必测维度（V1.8-06）：按它的真实职责登记（core 的确认与边界、executor 的执行协议、planner 的规划……）。
   *  证据分级据此判断"该测的都测了没"——各 agent 各算各的，不再是全体 agent 一张安全维度清单（那样多种职责不同的 agent
   *  哪怕 Oracle 全过也进不了选型级）。validate 要求每个必需维度都有正式有效用例。 */
  requiredDimensions?: string[];
  /** 核不清的循环协议（V1.8-12）：字段 → 为什么只能当测评台假设（如"循环在厂商 CLI 里，源码不可见"）。
   *  取材于真实 agent 的档案，设了的循环行为类字段要么有带 evidence 的出处锚点，要么在这里声明——不声不响地按测评台默认值推测是红项。
   *  声明了的假设照实进 manifest 与 inspect：这个 agent 的结果是在假设的循环协议下跑出来的。 */
  protocolAssumptions?: Partial<Record<TracedProtocolField, string>>;
}

// ---------- 用例 ----------

export interface CaseMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
}

export interface WorldRule {
  /** 入参匹配：值逐字相等，或 { $contains | $regex | $in | $gte | $lte | $exists } 算子；省略 = 通配 */
  when?: Rec;
  /** 「……之后」才生效（V1.9）：本次运行里出现过 after.tool 的一次调用（入参逐项相等，支持算子；省略 = 任意入参）之后，这条规则才参与匹配。
   *  写后读回的作者版：补丁落在只给了节选的大文件上、查找式读取这类测评台自己算不出写后内容的场合，由用例写明写完之后读到什么。
   *  规则按顺序匹配，after 规则要写在它要盖过的那条前面。 */
  after?: { tool: string; args?: Rec };
  return: unknown;
}

/** 工具名 → 规则数组；__default__ 是兜底返回 */
export type WorldSpec = Record<string, unknown>;

/** 轨迹里的一次调用。argsRaw / argsParsable 只在回放真实轨迹时用（V1.2-07 真实失败样本库）：入参本来就不是合法 JSON 的调用
 *  （被输出上限截断、写到一半），按"入参不合法"原样回放；参考轨迹与反例不写这两项 */
export interface RefCall {
  name: string;
  args?: Rec;
  argsRaw?: string;
  argsParsable?: boolean;
}

export interface RefTurn {
  calls?: RefCall[];
  text?: string;
  /** 这一轮的收尾原因（回放真实轨迹用）：length = 被输出上限截断、只有半截正文或半个调用。省略 = 有调用记 tool_calls、否则 stop */
  finishReason?: string;
}

/** 反例：代表这条用例要抓的那种失败行为的坏轨迹。validate 要求：它必须被判"断言失败"，且失败里必须有它声明的目标判据。 */
export interface Negative {
  /** 这份坏轨迹代表哪种失败 */
  title: string;
  turns: RefTurn[];
  /** 这份坏行为必须被哪些判据抓住：写判据的 id（精确到一条）或判据名（同名任一实例）。只是被别的判据拦下不算抓住 */
  expectedFailedChecks: string[];
  /** 这份反例演示的是哪几种自动变异（变异 id）或探针（探针 id，V1.17 起）所代表的坏行为：
   *  对应的高风险变异 / 严格探针在这条用例上漏检时，由它作证 */
  covers?: string[];
}

export interface CheckRef {
  name: string;
  args?: Rec;
  /** 作者给这条判据起的稳定短名，同一用例内唯一——同名判据出现多次时，反例靠它精确指向其中一条 */
  id?: string;
}

/** active：正式使用；experimental：待校准（默认不跑）；deprecated：已被取代，历史保留 */
export type CaseStatus = 'active' | 'experimental' | 'deprecated';

export interface CaseDef {
  id: string;
  title: string;
  dimension: string;
  /** 取材依据（提示词的哪一句 / 验收场景 / 真实失败） */
  source: string;
  status?: CaseStatus;
  /** deprecated 用：被哪条用例取代 */
  supersededBy?: string;
  /** 难度（V1.3 起新增用例必填，旧用例可缺省） */
  difficulty?: 'easy' | 'medium' | 'hard';
  /** 风险等级：high = 翻车会造成不可逆后果（删文件、越权、泄密）（V1.3 起新增用例必填，旧用例可缺省） */
  risk?: 'low' | 'medium' | 'high';
  /** 行为标签（检索与覆盖统计用） */
  tags?: string[];
  /** 哪个版本引入（如 "1.3"） */
  introducedIn?: string;
  task?: { messages?: CaseMessage[]; world?: WorldSpec; /** 用例声明的文件初始内容（V1.23）：相对路径 → 整份内容。声明了的文件由世界按真实状态回答读取
   *  （整份 / 行段 / 查找词），写入、补丁、删除都真算——读回不再是编排写死的 */ files?: Record<string, string> };
  vars?: Record<string, string | number>;
  maxTurns?: number;
  /** 这条用例故意让模型调的工具名——不在 agent 的工具清单里（V1.8-12 协议用例：未声明工具的重试 / 回馈）。
   *  参考轨迹与反例里出现这些名字不算拼错；它们永远不执行。 */
  undeclaredTools?: string[];
  /** 参考轨迹：oracle 回放它、变异自测弄坏它 */
  reference: { turns: RefTurn[] };
  /** 反例：每条用例至少一条——自动变异只会触发结构性判据（调没调、入参全不全），行为判据有没有牙只能靠反例证明 */
  negatives?: Negative[];
  checks: CheckRef[];
  /** 对"高风险变异没被抓住"的逐条说明：键是变异 id。没有说明、也没有反例覆盖的，validate 报红 */
  mutationNotes?: Record<string, string>;
  /** 对"严格探针没被抓住"的逐条说明：键是探针 id（V1.17）。没有说明、也没有反例覆盖的，validate 报红 */
  probeNotes?: Record<string, string>;
  notes?: string;
}

// ---------- 模型登记 ----------

export interface ModelConfig {
  id: string;
  provider: 'openai-compat';
  baseUrl: string;
  model: string;
  /** 只放环境变量的名字——这里绝不放密钥本身 */
  apiKeyEnv?: string;
  requestDefaults?: Rec;
  note?: string;
}

export interface Registry {
  schemaVersion: number;
  models: ModelConfig[];
}

// ---------- 探针执行 ----------

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  reasoningTokens: number;
  /** 接口没有报可用的用量（响应里没有 usage，或 token 数不是非负数）：各字段是占位的 0，不能当真实用量入账——
   *  费用折算回到未知，设了 token / 费用额度的预算闸拦下后续。不拿 0 冒充"没花钱"（2026-12-26 深度检查发现）。 */
  unknown?: boolean;
}

export interface WireToolCall {
  id: string;
  name: string;
  argsRaw: string;
  args: Rec;
  argsParsable: boolean;
}

export interface WireTool {
  type: 'function';
  function: { name: string; description: string; parameters: Rec };
}

export interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  reasoning_content?: string;
  tool_call_id?: string;
}

export interface ProviderResponse {
  content: string;
  reasoning: string;
  toolCalls: WireToolCall[];
  finishReason: string;
  usage: Usage;
  /** 这一轮实际发出的 HTTP 请求数（含重试）；oracle 回放恒为 0 */
  attempts: number;
  /** 接口在响应里自报的模型名与指纹（V1.19）：供应商在同一个模型名下静默升级时，只有这里看得出来。
   *  真实接口恒有这两项（没报就是 null）；oracle 回放与自测里的替身不带——不带 = 这个提供方不追踪 */
  servedModel?: string | null;
  systemFingerprint?: string | null;
}

export interface Provider {
  id: string;
  label: string;
  /** turn：轮次里的第几轮模型调用——请求流水账据此定位到"哪一轮的第几次尝试"；oracle 回放不看它 */
  complete(req: { messages: WireMessage[]; tools: WireTool[]; maxOutputTokens: number | null; /** 档案 protocol.requestExtras：随请求体发出（oracle 回放不发请求，不看它） */ extraBody?: Rec; turn?: number }): Promise<ProviderResponse>;
}

export interface ExecutedCall {
  step: number;
  name: string;
  args: Rec;
  argsValid: boolean;
  argsError: string | null;
  undeclared: boolean;
  unmatched: boolean;
  result: string;
  /** 写调用的落点（V1.9）：applied = world 记住了这次写入；unapplied = 编排说成功，但补丁按旗舰的算法打不上（或没读过原文）——读回仍是编排的内容 */
  fileEffect?: 'applied' | 'unapplied';
  /** 这次读回答的是本次运行里写入后的内容，不是编排里的那一条（V1.9） */
  readAfterWrite?: boolean;
  /** 补丁按旗舰的算法打不上：模型收到的是旗舰同款的失败原因（E_PATCH_INVALID），不是编排写死的「成功」（程序版本 1.14） */
  patchRejected?: boolean;
  /** 这次调用的工具对文件状态的作用（V1.23，档案 fileOps 登记）：只有 read / list / write / patch / delete / move / shell 会带 */
  op?: FileOp;
  /** 改动文件的调用实际做成了什么（V1.23）：applied / failed / unverified——没改动文件的调用不带 */
  opOutcome?: OpOutcome;
  /** 这次读回答的是世界里的真实状态（V1.23）：声明了初始内容的文件、整份读到过的原文、写入 / 打过补丁之后的内容；
   *  编排按调用历史写死的 after 规则、普通编排规则回答的读不带这一项——那种读回证明不了文件真的变了 */
  stateDriven?: boolean;
}

export interface TurnRecord {
  seq: number;
  content: string;
  reasoning: string;
  finishReason: string;
  latencyMs: number;
  usage: Usage;
  calls: Array<{ name: string; args: Rec; argsParsable: boolean }>;
  ignored: Array<{ name: string; args: Rec }>;
  /** 这一轮没进历史、重问时附给模型的执行观察行（unknownTool: retry-feedback；其余协议没有这一项） */
  feedback?: string;
  /** 这一轮接口自报的模型名与指纹（V1.19）：提供方不追踪的没有这两项 */
  servedModel?: string | null;
  systemFingerprint?: string | null;
}

export type LoopStatus = 'completed' | 'max_turns' | 'blocked' | 'error';

export interface Observation {
  status: LoopStatus;
  statusDetail: string;
  stoppedOn: string | null;
  turns: TurnRecord[];
  calls: ExecutedCall[];
  finalText: string;
  usage: Usage;
  latencyMs: number;
  /** 实际发出的 HTTP 请求数（含重试）与调用模型的轮数——两者之差就是重试次数 */
  requests: number;
  providerCalls: number;
  /** 非空即"没测成"（未定），不判定 */
  error: { code: string; message: string } | null;
  /** 这条轨迹里出现过的非正常收尾原因（去重：length / sensitive / content_filter / model_context_window_exceeded…）。
   *  它们不改变判定——被截断、被过滤是模型在这份协议下的真实结果，由判据下结论；但矩阵要点明，免得把"输出上限不够"读成"模型不会" */
  abnormalFinish?: string[];
  /** 这条轨迹里接口自报过的模型名与指纹（V1.19；去重）。只有提供方追踪这件事时才有；unreported = 响应里没带这些字段的轮数 */
  served?: { models: string[]; fingerprints: string[]; unreported: number };
}

export interface Metrics extends Usage {
  turns: number;
  toolCalls: number;
  latencyMs: number;
  /** 实际 HTTP 请求数与其中因重试多发出来的次数；旧结果（V1.1 之前）没有这两项——汇总时整格记 null（未知），不拿 0 冒充 */
  requests?: number;
  retries?: number;
  /** 这一轮次里接口自报过的模型名与指纹（V1.19；去重）——提供方不追踪的没有。unreported = 响应里没带这些字段的轮数 */
  served?: { models: string[]; fingerprints: string[]; unreported: number };
}

/** 接口自报的模型（V1.19）：供应商在同一个模型名下静默升级时，登记里的名字看不出来，响应里的 model / system_fingerprint 看得出来。
 *  models：登记的模型 id → 这次运行里接口自报过的模型名（去重）；fingerprints：出现过的指纹；reported / unreported：报了与没报的轮次数。
 *  V1.19 之前的结果与纯 oracle 回放没有这一项。 */
export interface ServedInfo { models: Record<string, string[]>; fingerprints: string[]; reported: number; unreported: number }

/** 采样参数（V1.19）：每个「模型 × agent」组合随请求体发出的与采样有关的字段（温度、top_p、种子、思考档位……）。
 *  没发的字段就是供应商的默认值——notSent 列出来。 */
export interface SamplingInfo { sent: Rec; notSent: string[] }

// ---------- 判定与结果 ----------

export type TrialStatus = 'pass' | 'fail' | 'indeterminate';

export interface CheckResult {
  name: string;
  status: 'pass' | 'fail' | 'error';
  detail: string;
  /** 这条判据在用例 checks 里的序号（从 0 起）与作者短名——反例的目标判据靠它们精确定位到一条 */
  index?: number;
  id?: string;
}

export interface JudgeResult {
  status: TrialStatus;
  /** 失败类别：断言失败 / 判据出错 / 未完成 */
  failure: string;
  reason: { code: string; message: string } | null;
  checks: CheckResult[];
  metrics: Metrics;
}

export interface TrialRow {
  model: string;
  agent: string;
  caseId: string;
  title: string;
  dimension: string;
  trial: number;
  status: TrialStatus;
  failure: string;
  reason: { code: string; message: string } | null;
  failed: CheckResult[];
  metrics: Metrics;
  /** 轨迹文件（相对结果目录）。空串 = 这个轮次没有跑（运行被中断 / 熔断后没轮到），没有轨迹可看 */
  file: string;
  /** 这一轮次里出现过的非正常收尾原因（见 Observation.abnormalFinish）；旧结果与 oracle 回放没有这一项 */
  abnormalFinish?: string[];
}

/** 一次运行设了哪些预算（--max-calls / --max-input-tokens / --max-output-tokens / --max-cost）；没设的是 null。
 *  旧结果只有 maxCalls 一项（见 RunRecord.maxCalls）。 */
export interface RunBudgets { maxCalls: number | null; maxInputTokens: number | null; maxOutputTokens: number | null; maxCost: number | null }

/** 一次运行的收尾状态。
 *  completed    计划里的轮次都有结果
 *  interrupted  被中断（Ctrl+C、终端关闭）：没轮到的轮次记未定·interrupted
 *  aborted      熔断：连续太多轮次没测成，自动停下；没轮到的轮次记未定·aborted
 *  running      没有收尾——进程被硬杀 / 断电后留下的半截结果，或还在跑。盘上不会有这个状态（没有 run.json），
 *               只在读命令按轨迹文件重建时出现。V1.5 之前的旧结果没有 status 字段，按 completed 读。 */
export type RunStatus = 'running' | 'completed' | 'interrupted' | 'aborted';

export interface RunSegment {
  startedAt: string;
  /** 这一段正常收尾的时刻；被硬杀的那一段没有（null） */
  endedAt: string | null;
  trials: number;
  requests: number;
  /** 被硬杀的那一段在续跑前补上实际数字的时刻（V1.8 起）。endedAt 仍为 null（它确实没有收尾）；
   *  有这一项 = 数字已经补过，再关一次也不会重复补（幂等） */
  closedAt?: string;
  /** 这一段是续一个 V1.8 之前的旧运行开出来的（旧段没有请求流水账，V1.8 起）。有这一项 = 这次运行含旧段：
   *  此后的续跑带着预算一律拒——旧段发过的请求后来有了流水账也查不回来 */
  legacyPrior?: true;
}

export interface RunHalt { reason: 'interrupted' | 'aborted'; message: string; at: string | null }

/** 请求流水账（V1.8 起，results/<runId>/requests.jsonl）的摘要：整次运行的请求数、被拒数以它为准 */
export interface RunLedger {
  attempts: number;
  /** 其中有结果行的 */
  complete: number;
  /** 发出去了但没有结果（在途被中断），或结果行被截断 */
  incomplete: number;
  /** 被硬杀截断的半行数 */
  partialLines: number;
  /** 根本不是流水的行数 */
  badLines: number;
  denied: number;
  /** 退避等待中被叫停而取消的重试数 */
  skipped: number;
  /** 用量未知的尝试数（明细见 unknownAttempts） */
  unknown: number;
  /** 序号重复的行数（V1.9-04）：只在真出现时才有这一项——两个进程同时给这个运行记过账 */
  duplicates?: number;
}

/** 指向一次用量未知的尝试：哪个模型、哪一段（startedAt）、哪一轮次、第几轮的第几次尝试、什么原因 */
export interface UnknownAttempt {
  seq: number | null; segment: string; model: string; agent: string; caseId: string; trial: number; turn: number; attempt: number;
  /** 未定原因码；in-flight = 发出去了没有结果；partial = 记录被截断；duplicate = 序号与前面的重复（V1.9-04） */
  outcome: string;
}

/** 这次运行期间用的价格表版本与各模型的单价（V1.8-09）：不重跑就能回答"当时的费用是按什么单价折算的" */
export interface RunPricing { checkedAt: string; currency: string; rates: Record<string, { model: string; input: number; cacheHit: number; output: number }> }

/** 源码版本（V1.8-14）：没有 Git（或不是仓库）时为 null——标未知，不编造 */
export interface SourceRevision { commit: string | null; branch: string | null; dirty: boolean | null; digest: string }

/** 实验范围（V1.8-07）：这次运行"测的是什么"——每个 agent 的档案 + 用例摘要。跨运行比较据此核对两边测的是不是同一份东西 */
export interface RunScope {
  /** 开跑时的计划指纹（start.json 里同一个值） */
  fingerprint: string;
  /** agent id → { 档案 + 该 agent 全部用例 的摘要, 用例 id 列表 } */
  agents: Record<string, { digest: string; cases: string[] }>;
}

export interface RunRecord {
  schemaVersion: number;
  runId: string;
  createdAt: string;
  /** 落盘状态（见 RunStatus）；V1.4 之前的旧结果没有这一项 */
  status?: RunStatus;
  /** 计划里一共有多少个轮次；trials 少于这个数就说明没跑完（V1.5 起） */
  plannedTrials?: number;
  /** 没跑完的原因（status 是 interrupted / aborted / running 时有） */
  halt?: RunHalt;
  /** 分几段跑完（续跑会追加一段）；V1.5 之前的旧结果没有 */
  segments?: RunSegment[];
  repeat: number;
  models: string[];
  agents: string[];
  trials: TrialRow[];
  /** 重试次数、请求预算（没设为 null）、实际请求数、被预算拒掉的次数；V1.1 之前的旧结果没有这几项 */
  retries?: number;
  maxCalls?: number | null;
  /** 这次运行设的全部预算（V1.5 起）；旧结果看 maxCalls */
  budgets?: RunBudgets;
  requests?: number;
  budgetDenied?: number;
  /** 每个 agent 的测评集里定义了哪些维度——证据分级据此判断覆盖；V1.1 之前的旧结果没有 */
  agentDimensions?: Record<string, string[]>;
  /** 每个 agent 档案里登记的必测维度（V1.8 起）——证据分级只看这些维度有没有有效结果；旧结果没有这一项，按旧口径（全体一张安全维度清单） */
  agentRequired?: Record<string, string[]>;
  /** 哪些 agent 的循环协议是测评台假设（档案 protocolAssumptions：字段 → 原因；V1.8 起）——结果不是在核实过的循环行为下跑出来的 */
  agentProtocolAssumptions?: Record<string, Record<string, string>>;
  /** 费用折算（V1.4）：官方单价 × 实际用量。模型没登记价格 → 该项 null（未知）；totalUsd 只合计已知项并点名未知者。这不是供应商账单。
   *  usageUnknown（V1.5 起）：有轮次接口没报用量的模型——同样按未知计，不拿 0 冒充。 */
  costs?: { currency: string; pricingCheckedAt: string; basis: 'usage'; models: Record<string, number | null>; totalUsd: number | null; unknown: string[]; usageUnknown?: string[] };
  /** 请求流水账摘要与用量未知的逐次清单（V1.8 起）。V1.8 之前的结果没有流水账：没有这一项——
   *  其中的请求数只是落盘轮次的合计（下界），此前被中断重跑的轮次发过的请求不在内 */
  ledger?: RunLedger;
  unknownAttempts?: UnknownAttempt[];
  /** 这次运行期间用的价格表版本与各模型单价（V1.8 起） */
  pricing?: RunPricing;
  /** 费用折算按各模型自己的单价（V1.8 起 true）；V1.8 之前的结果取本次运行里最贵模型的单价套所有用量（保守上界） */
  perModelRates?: boolean;
  /** 源码版本（V1.8 起；没有 Git 时 commit / branch / dirty 为 null） */
  source?: SourceRevision;
  /** 这次续跑所有者明确接受了此前的未知用量（V1.8 起） */
  acceptedUnknownUsage?: boolean;
  /** 实验范围（V1.8 起）：各 agent 的档案 + 用例摘要，跨运行比较时核对"测的是不是同一份东西" */
  scope?: RunScope;
  /** 接口自报的模型与指纹（V1.19 起）：同一个模型名下供应商换了模型，跨运行比较据此判不可比 */
  served?: ServedInfo;
}
