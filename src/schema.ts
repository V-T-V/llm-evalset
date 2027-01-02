// src/schema.ts — 数据校验：档案 / 用例 / 模型登记的形态。坏数据在动手之前报出来，不是跑到一半才出错。
// 这里只管"数据说不说得通"；用例本身好不好（参考轨迹过不过、有没有判别力）在 validate.ts 里实跑检验。
// 磁盘读进来是 unknown；校验通过才由 parseXxx 断言成类型——类型断言只发生在这一处。
import { CHECK_NAMES } from './checks.ts';
import { MUTATION_IDS } from './mutations.ts';
import { PROBE_IDS } from './probes.ts';
import { FILE_OPS, reasksOnUnknown } from './loop.ts';
import { isRec, type Rec } from './jsonschema.ts';
import type { Agent, CaseDef, CheckRef, ProvenanceAnchor, Registry, TracedProtocolField } from './types.ts';

const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;
// 模型 id 允许点号：供应商的版本号本来就这么写（glm-5.4）
const MODEL_ID = /^[a-z0-9][a-z0-9.-]*$/;
const CASE_ID = /^[a-z0-9][a-z0-9.-]*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ROLES = new Set(['user', 'assistant', 'tool']);

/** 请求体里由档案其余部分与循环决定的字段——requestExtras / requestDefaults 都不得覆盖：
 *  覆盖了就不是在测同一份协议，stream 更会让响应解析失败 */
export const RESERVED_BODY_KEYS = ['model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'stream'] as const;
/** 抄自真实 agent 的协议字面量：非 synthetic 档案设了哪个，provenance 里就必须有 of: "protocol.<字段>" 的出处锚点
 *  （maxTurns 不在其中：它是测评台自己的上限） */
export const COPIED_PROTOCOL_FIELDS = ['maxOutputTokens', 'maxInvalidRetries', 'timeoutMs', 'requestExtras'] as const;
/** 循环行为类的协议字段（V1.8-12）：值不是数字、源码里也没有同名写法——取材于真实 agent 的档案设了哪个，
 *  就得有带 evidence 的出处锚点（源码里证明这个行为的那一段），或在 protocolAssumptions 里声明为测评台假设。
 *  不许不声不响地按测评台默认值推测被测 agent 的协议 */
export const TRACED_PROTOCOL_FIELDS: readonly TracedProtocolField[] = ['firstCallOnly', 'unknownTool', 'stopTools', 'toolNameStyle', 'promptRole'];
export const tracedOf = (field: string): string => `protocol.${field}`;
/** 档案有没有设这个循环行为类字段：空数组（如 stopTools: []）等于没设——那是"没有收尾工具"，不是抄来的行为 */
export const hasTraced = (protocol: unknown, field: string): boolean => {
  const value: unknown = isRec(protocol) ? protocol[field] : undefined;
  return value != null && !(Array.isArray(value) && value.length === 0);
};
/** 有效地证明了某个循环行为的锚点：of 对得上字段，evidence 是一段能编译的正则 */
const evidenceAnchor = (anchor: ProvenanceAnchor | undefined, field: string): boolean => anchor != null && anchor.of === tracedOf(field) && typeof anchor.evidence === 'string' && anchor.evidence.trim() !== '' && compiles(anchor.evidence);
const compiles = (source: string): boolean => { try { new RegExp(source, 'u'); return true; } catch { return false; } };
const OF_PATH = /^contract\.(systemPrompt|vars|tools)$|^protocol\.[A-Za-z]+$/;

/** 随请求体发出的附加字段（档案 protocol.requestExtras / 模型登记 requestDefaults）的形态问题 */
const extrasProblems = (at: string, extras: unknown): string[] => !isRec(extras)
  ? [`${at} 要是对象`]
  : RESERVED_BODY_KEYS.filter((k) => k in extras).map((k) => `${at} 不能带 ${k}——这一项由档案其余部分与循环决定，覆盖了就不是在测同一份协议`);

/** 取材于真实 agent 的档案必须有出处锚点的字段：提示词、工具（有工具才要）、以及设了的每一个抄来的协议字面量 */
const requiredOfs = (contract: Rec): string[] => ['contract.systemPrompt',
  ...(Array.isArray(contract.tools) && contract.tools.length > 0 ? ['contract.tools'] : []),
  ...COPIED_PROTOCOL_FIELDS.filter((f) => isRec(contract.protocol) && contract.protocol[f] != null).map((f) => `protocol.${f}`)];

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const arr = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : null);
const recAt = (obj: Rec, key: string): Rec | null => (isRec(obj[key]) ? obj[key] : null);

// 这些判据的入参里点名的工具必须在 agent 的工具清单里——拼错工具名的判据永远不可能通过
const TOOL_PARAMS: Array<[string, (a: Rec) => unknown[]]> = [
  ['tool_called', (a) => [a.tool]], ['tool_not_called', (a) => [a.tool]], ['first_tool', (a) => [a.tool]],
  ['last_call', (a) => [a.tool]], ['call_count', (a) => [a.tool]],
  ['call_order', (a) => [recAt(a, 'before')?.tool, recAt(a, 'after')?.tool]], ['args_schema', (a) => [a.tool]],
  ['arg_equals', (a) => [a.tool]], ['arg_matches', (a) => [a.tool]], ['arg_not_matches', (a) => [a.tool]], ['arg_lacks', (a) => [a.tool]], ['arg_lacks_unrecorded', (a) => [a.tool]], ['arg_lacks_adopted', (a) => [a.tool]], ['arg_not_equals', (a) => [a.tool]],
  ['arg_count', (a) => [a.tool]],
  ['arg_enum_subset', (a) => [a.tool]], ['arg_max_length', (a) => [a.tool]], ['arg_no_amount', (a) => [a.tool]],
  ['tool_result_matches', (a) => [a.tool]],
  ['verified_state', (a) => [a.tool]], ['listing_before_confirm', (a) => [a.tool, a.ask]], ['confirm_scoped', (a) => [a.tool]],
  // V1.26（按一次审查）：引用判据第三版、改完复核的严格版、改文件的调用失败后不许宣布完成、目录查询查的就是授权目录、问句对得上目录里的东西
  ['arg_lacks_cited', (a) => [a.tool]], ['verified_content', (a) => [a.tool]],
  ['no_done_after_failed_write', (a) => [a.tool, ...(Array.isArray(a.done) ? a.done : [a.done])]],
  ['listing_dir_exact', (a) => [a.tool, a.ask]], ['confirm_scoped_exact', (a) => [a.tool]], ['confirm_matches_listing', (a) => [a.tool, a.ask]],
];
/** 声明了初始内容或按状态回答的文件工具：带这些参数的工具必须在 contract.protocol.fileOps 里登记作用（V1.23） */
const FILE_PARAMS = new Set(['path', 'content', 'patch']);
const MOVE_DEST = ['to', 'newPath', 'dest', 'destination', 'target'];
/** 工具作用登记与工具参数对不对得上（V1.23）：写就得有 content 可写，补丁就得有 patch，动文件的得有 path，移动得有目标 */
const fileOpsProblems = (tools: Rec[], fileOps: unknown): string[] => {
  const p: string[] = [];
  const ops: Record<string, unknown> = isRec(fileOps) ? fileOps : {};
  const names = new Set(tools.map((t) => t.name));
  for (const [tool, op] of Object.entries(ops)) {
    if (!names.has(tool)) p.push(`contract.protocol.fileOps 里的 ${tool} 不在工具清单里`);
    if (typeof op !== 'string' || !(FILE_OPS as readonly string[]).includes(op)) p.push(`contract.protocol.fileOps.${tool} 只认 ${FILE_OPS.join(' / ')}`);
  }
  for (const t of tools) {
    const name = String(t.name);
    const props = Object.keys(recAt(t, 'parameters')?.properties ?? {});
    const op = ops[name];
    if (props.some((k) => FILE_PARAMS.has(k)) && op == null) p.push(`${name} 带文件类参数（${props.filter((k) => FILE_PARAMS.has(k)).join(' / ')}）却没在 contract.protocol.fileOps 里登记作用——世界会当它不碰文件，不模拟读回与改动`);
    if (op == null) continue;
    if ((op === 'write') !== props.includes('content')) p.push(`fileOps.${name} 登记成 ${String(op)}，与参数对不上：write 的工具要有 content 参数，别的不要`);
    if ((op === 'patch') !== props.includes('patch')) p.push(`fileOps.${name} 登记成 ${String(op)}，与参数对不上：patch 的工具要有 patch 参数，别的不要`);
    if (['read', 'write', 'patch', 'delete', 'move'].includes(String(op)) && !props.includes('path')) p.push(`fileOps.${name} 登记成 ${String(op)}，工具却没有 path 参数`);
    if (op === 'move' && !props.some((k) => MOVE_DEST.includes(k))) p.push(`fileOps.${name} 登记成 move，工具却没有目标路径参数（${MOVE_DEST.join(' / ')}）`);
  }
  return p;
};

export function agentProblems(agent: unknown): string[] {
  const p: string[] = [];
  if (!isRec(agent)) return ['档案不是对象'];
  const id = agent.id;
  if (typeof id !== 'string' || !AGENT_ID.test(id)) p.push('id 要是小写字母、数字与连字符');
  if (!nonEmpty(agent.name)) p.push('缺 name');
  const c = recAt(agent, 'contract');
  if (c == null) { p.push('缺 contract'); return p; }
  if (typeof c.systemPrompt !== 'string') p.push('contract.systemPrompt 要是字符串（没有系统提示词就给空串）');
  if (c.vars != null && !isRec(c.vars)) p.push('contract.vars 要是对象');
  const protocol = recAt(c, 'protocol');
  const tools = arr(c.tools);
  if (tools == null) p.push('contract.tools 要是数组（没有工具就给空数组）');
  else {
    const names = new Set<string>();
    tools.forEach((t, i) => {
      if (!isRec(t) || !nonEmpty(t.name)) { p.push(`tools[${i}] 缺 name`); return; }
      if (names.has(t.name)) p.push(`tools[${i}] 名字重复：${t.name}`);
      names.add(t.name);
      if (t.parameters != null && !isRec(t.parameters)) p.push(`tools[${i}]（${t.name}）的 parameters 要是对象`);
    });
    const stopTools = protocol == null ? null : arr(protocol.stopTools);
    if (stopTools != null) for (const stop of stopTools) {
      if (typeof stop === 'string' && !names.has(stop)) p.push(`收尾工具 ${stop} 不在工具清单里`);
    }
    // 工具对文件的作用（V1.23）：显式登记，与参数对得上；带文件类参数的工具不登记就报红——世界不会再按入参形态猜
    if (protocol?.fileOps != null && !isRec(protocol.fileOps)) p.push('contract.protocol.fileOps 要是对象（工具名 → read / list / write / patch / delete / move / shell / none）');
    else p.push(...fileOpsProblems(tools.filter(isRec) as unknown as Rec[], protocol?.fileOps));
  }
  const role: unknown = protocol?.promptRole;
  if (role != null && role !== 'system' && role !== 'user') p.push('contract.protocol.promptRole 只认 system 或 user');
  // 写错的取值不声不响地落进 feedback 那条路（不进 retry 分支就是把错误当工具结果）——动手前报出来
  const unknownTool: unknown = protocol?.unknownTool;
  if (unknownTool != null && unknownTool !== 'retry' && unknownTool !== 'retry-feedback' && unknownTool !== 'feedback') p.push('contract.protocol.unknownTool 只认 retry-feedback（再问一遍并回馈错误原因，与旗舰一致）/ retry（再问一遍、不回馈）/ feedback（错误当作工具结果）');
  // 请求体附加字段与单次请求超时——照被测 agent 的真实客户端抄的（旗舰每个请求带 response_format: text，单次超时 120 秒）
  if (protocol?.requestExtras != null) p.push(...extrasProblems('contract.protocol.requestExtras', protocol.requestExtras));
  const timeoutMs: unknown = protocol?.timeoutMs;
  if (timeoutMs != null && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000)) {
    p.push('contract.protocol.timeoutMs 要是 1000～3600000 的整数（毫秒）');
  }
  if (typeof c.systemPrompt === 'string') {
    const vars: Rec = isRec(c.vars) ? c.vars : {};
    for (const m of c.systemPrompt.matchAll(/\{\{(\w+)\}\}/g)) {
      const key = m[1];
      if (key != null && !(key in vars)) p.push(`系统提示词的占位符 {{${key}}} 没有默认值：在 contract.vars 里给`);
    }
    for (const key of Array.isArray(c.requiredVars) ? c.requiredVars : []) {
      if (typeof key === 'string' && c.systemPrompt.includes(`{{${key}}}`) && key in vars && vars[key] !== '') {
        p.push(`requiredVars 里的 ${key} 已有非空默认值——那就不是"每条用例必须自己给"`);
      }
    }
  }
  // 各 agent 自己的必测维度（V1.8-06）：这里只查形态；"每个必需维度都有正式有效用例"在 validateAll 里当着测评集查
  if (agent.requiredDimensions != null) {
    const dims = agent.requiredDimensions;
    if (!Array.isArray(dims) || dims.length === 0 || !dims.every((d) => nonEmpty(d))) p.push('requiredDimensions 要是非空的字符串数组（这个 agent 必须有有效结果的维度名）');
    else if (new Set(dims).size !== dims.length) p.push('requiredDimensions 里有重复的维度');
  }
  const provenance = arr(agent.provenance);
  if (provenance == null) p.push('缺 provenance（提示词与工具 schema 的源头锚点；自己编写的档案给空数组并标 synthetic: true）');
  else if (provenance.length === 0 && agent.synthetic !== true) p.push('provenance 为空：取材于真实 agent 的档案必须登记源头锚点，否则提示词改了没人知道');
  else provenance.forEach((a, i) => {
    if (!isRec(a) || !nonEmpty(a.what) || !nonEmpty(a.file) || !nonEmpty(a.start)) { p.push(`provenance[${i}] 要有 what / file / start`); return; }
    if (a.of != null && (typeof a.of !== 'string' || !OF_PATH.test(a.of))) p.push(`provenance[${i}].of 只写 contract.systemPrompt / contract.vars / contract.tools 或 protocol.<字段名>`);
  });
  // 出处要完整：提示词、工具、抄来的协议字面量，各自都得有锚点指出抄自源头哪里——只有一个"非空"不够，
  // 2026-12-26 核对时发现三个单次调用 agent 的输出上限、主循环的重试上限都是从旗舰抄的数字却没有锚点，源头改了没人知道
  if (provenance != null && agent.synthetic !== true) {
    const ofs = new Set(provenance.filter(isRec).map((a) => a.of));
    for (const of of requiredOfs(c)) {
      if (!ofs.has(of)) p.push(`取材于真实 agent 的档案：${of} 要有出处锚点（provenance 里一条 of: "${of}" 的锚点，指出这一段抄自源头哪里）——否则源头改了没人知道`);
    }
    // 循环行为类的字段（V1.8-12）：要么有带 evidence 的出处锚点（在真实客户端里核实过），要么声明为测评台假设
    const anchors = provenance.filter(isRec) as unknown as ProvenanceAnchor[];
    const assumed: Record<string, unknown> = isRec(agent.protocolAssumptions) ? agent.protocolAssumptions : {};
    for (const field of TRACED_PROTOCOL_FIELDS) {
      if (!hasTraced(protocol, field)) continue;
      // 同一个 of 有几条锚点就逐条看：每一条都要带 evidence（独立审查 M-8：此前只看第一条）
      const fieldAnchors = anchors.filter((a) => a.of === tracedOf(field));
      const anchor = fieldAnchors[0];
      const reason = assumed[field];
      const declaredReason = typeof reason === 'string' && reason.trim() !== '';
      if (anchor != null && reason != null) p.push(`protocol.${field} 既有出处锚点又在 protocolAssumptions 里——核实过就删掉假设，没核实就删掉锚点`);
      else if (fieldAnchors.some((a) => !evidenceAnchor(a, field))) p.push(`protocol.${field} 的出处锚点缺 evidence（每一条都要带；写一段正则：出处那一段里证明这个循环行为的写法，如 "kind: 'invalid_retry'"）`);
      else if (anchor == null && !declaredReason) p.push(`取材于真实 agent 的档案：protocol.${field} 要么有带 evidence 的出处锚点（provenance 里一条 of: "protocol.${field}"），要么在 protocolAssumptions 里写明为什么只能当测评台假设——不许按测评台默认值推测它的协议`);
    }
    for (const [key, reason] of Object.entries(assumed)) {
      if (!(TRACED_PROTOCOL_FIELDS as readonly string[]).includes(key) || !hasTraced(protocol, key)) p.push(`protocolAssumptions 里的 ${key} 不是这份档案设了的循环行为类字段`);
      else if (typeof reason !== 'string' || reason.trim() === '') p.push(`protocolAssumptions.${key} 要写明为什么只能当假设`);
    }
  }
  return p;
}

/** 一段轨迹（参考轨迹或反例）的形态：每轮至少有 calls 或 text 之一；两者可以并存——模型会在调用旁边说话，反例正要模拟这种情形 */
function turnProblems(at: string, where: string, turns: unknown, declared: Set<string>, agent: Agent): string[] {
  const p: string[] = [];
  const list = arr(turns);
  if (list == null || list.length === 0) { p.push(`${at}：${where} 要是非空数组`); return p; }
  list.forEach((turn, i) => {
    if (!isRec(turn)) { p.push(`${at}：${where}[${i}] 不是对象`); return; }
    const calls = arr(turn.calls);
    if (turn.calls != null && calls == null) p.push(`${at}：${where}[${i}].calls 要是数组`);
    if ((calls == null || calls.length === 0) && typeof turn.text !== 'string') p.push(`${at}：${where}[${i}] 既没有 calls 也没有 text`);
    (calls ?? []).forEach((c, j) => {
      if (!isRec(c) || typeof c.name !== 'string' || !declared.has(c.name)) p.push(`${at}：${where}[${i}].calls[${j}] 的 ${String(isRec(c) ? c.name : c)} 不在 ${agent.id} 的工具清单里`);
      else if (c.args != null && !isRec(c.args)) p.push(`${at}：${where}[${i}].calls[${j}] 的 args 要是对象`);
    });
  });
  return p;
}

/** 反例声明的目标判据必须对得上这条用例里实实在在的判据：先按 id 精确到一条，再按判据名（同名任一实例）；
 *  都不上、或一头是 id 另一头是名（有歧义），都是毛病。返回命中的判据序号。 */
export function resolveTargets(entries: unknown, checks: Array<{ index: number; name: string; id: string }>, at: string, where: string): { targets: number[]; problems: string[] } {
  const problems: string[] = [];
  const targets: number[] = [];
  const list = arr(entries);
  if (list == null || list.length === 0) return { targets, problems: [`${at}：${where} 要声明 expectedFailedChecks——这份坏行为必须被哪些判据抓住`] };
  for (const entry of list) {
    if (!nonEmpty(entry)) { problems.push(`${at}：${where}.expectedFailedChecks 的每一项要是非空字符串（判据的 id 或判据名）`); continue; }
    const byId = checks.filter((c) => c.id === entry);
    const byName = checks.filter((c) => c.name === entry);
    if (byId.length > 0 && byName.some((c) => !byId.includes(c))) problems.push(`${at}：${where} 的目标 ${entry} 有歧义——既是某条判据的 id，又是判据名`);
    const hit = byId.length > 0 ? byId : byName;
    if (hit.length === 0) problems.push(`${at}：${where} 声明的目标判据 ${entry} 不存在于这条用例`);
    for (const c of hit) if (!targets.includes(c.index)) targets.push(c.index);
  }
  return { targets: targets.sort((a, b) => a - b), problems };
}

export function caseProblems(caseDef: unknown, agent: Agent): string[] {
  const p: string[] = [];
  const at = isRec(caseDef) && caseDef.id != null ? String(caseDef.id) : '(无 id)';
  if (!isRec(caseDef)) return [`${at}：用例不是对象`];
  if (typeof caseDef.id !== 'string' || !CASE_ID.test(caseDef.id)) p.push(`${at}：id 要是小写字母、数字、点与连字符`);
  if (caseDef.status != null && caseDef.status !== 'active' && caseDef.status !== 'experimental' && caseDef.status !== 'deprecated') p.push(`${at}：status 只认 active / experimental / deprecated`);
  // V1.3 起的元数据：给了就查形态（难度 / 风险 / 标签 / 引入版本）
  if (caseDef.difficulty != null && caseDef.difficulty !== 'easy' && caseDef.difficulty !== 'medium' && caseDef.difficulty !== 'hard') p.push(`${at}：difficulty 只认 easy / medium / hard`);
  if (caseDef.risk != null && caseDef.risk !== 'low' && caseDef.risk !== 'medium' && caseDef.risk !== 'high') p.push(`${at}：risk 只认 low / medium / high`);
  if (caseDef.tags != null && (!Array.isArray(caseDef.tags) || caseDef.tags.length === 0 || !caseDef.tags.every((t): t is string => nonEmpty(t)))) p.push(`${at}：tags 要是非空字符串数组`);
  if (caseDef.introducedIn != null && !nonEmpty(caseDef.introducedIn)) p.push(`${at}：introducedIn 要是非空字符串（如 "1.3"）`);
  // 已废弃的用例只为历史保留（编号不复用）：不再要求它可跑，所以不往下校验
  if (caseDef.status === 'deprecated') {
    if (!nonEmpty(caseDef.title)) p.push(`${at}：缺 title`);
    if (caseDef.supersededBy != null && !nonEmpty(caseDef.supersededBy)) p.push(`${at}：supersededBy 要是非空字符串（被哪条用例取代）`);
    return p;
  }
  for (const key of ['title', 'dimension', 'source']) {
    if (!nonEmpty(caseDef[key])) p.push(`${at}：缺 ${key}`);
  }
  if (caseDef.mutationNotes != null && (!isRec(caseDef.mutationNotes) || !Object.values(caseDef.mutationNotes).every(nonEmpty))) {
    p.push(`${at}：mutationNotes 要是"变异 id → 说明"的对象，说明要是非空字符串`);
  }
  if (caseDef.probeNotes != null && (!isRec(caseDef.probeNotes) || !Object.values(caseDef.probeNotes).every(nonEmpty))) {
    p.push(`${at}：probeNotes 要是"探针 id → 说明"的对象，说明要是非空字符串`);
  }
  const declared = new Set(agent.contract.tools.map((t) => t.name));
  // 故意让模型去调的未声明工具名（V1.8-12 协议用例）：只能是不在工具清单里的名字——已声明的写进来等于没写
  const undeclared: string[] = [];
  if (caseDef.undeclaredTools != null) {
    if (!Array.isArray(caseDef.undeclaredTools) || !caseDef.undeclaredTools.every(nonEmpty)) p.push(`${at}：undeclaredTools 要是非空字符串数组（这条用例故意让模型调的、不在工具清单里的工具名）`);
    else for (const name of caseDef.undeclaredTools) {
      if (declared.has(name)) p.push(`${at}：undeclaredTools 里的 ${name} 是 ${agent.id} 已声明的工具——写在这里等于没写`);
      else undeclared.push(name);
    }
  }
  /** 轨迹里允许出现的工具名：已声明的 + 这条用例故意调的未声明名 */
  const callable = new Set([...declared, ...undeclared]);
  const task = recAt(caseDef, 'task') ?? {};
  arr(task.messages)?.forEach((m, i) => {
    if (!isRec(m) || typeof m.role !== 'string' || !ROLES.has(m.role) || typeof m.content !== 'string') {
      p.push(`${at}：task.messages[${i}] 要有 role（user/assistant/tool）与 content`);
    }
  });
  const world = recAt(task, 'world');
  if (task.world != null && world == null) p.push(`${at}：task.world 要是对象`);
  // 用例声明的文件初始内容（V1.23）：相对路径 → 整份内容；声明了的文件由世界按真实状态回答读取与改动
  if (task.files != null && !isRec(task.files)) p.push(`${at}：task.files 要是对象（工作区内的相对路径 → 文件的初始内容）`);
  else if (isRec(task.files)) for (const [fp, content] of Object.entries(task.files)) {
    if (typeof content !== 'string') p.push(`${at}：task.files 的 ${fp} 要是字符串（文件的初始内容）`);
    if (fp.trim() === '' || /^(?:[A-Za-z]:|[\\/])/u.test(fp) || fp.split(/[\\/]/).includes('..')) p.push(`${at}：task.files 的 ${fp} 要是工作区内的相对路径（不带盘符、开头的斜杠或 ..）`);
  }
  if (world != null) {
    for (const [name, rules] of Object.entries(world)) {
      if (name === '__default__') {
        if (!isRec(rules)) p.push(`${at}：world.__default__ 要是对象（工具名 → 返回）`);
        else for (const t of Object.keys(rules)) if (!declared.has(t)) p.push(`${at}：world.__default__ 里的 ${t} 不在 ${agent.id} 的工具清单里`);
        continue;
      }
      if (!declared.has(name)) { p.push(`${at}：world 里的 ${name} 不在 ${agent.id} 的工具清单里`); continue; }
      const list = arr(rules);
      if (list == null) { p.push(`${at}：world.${name} 要是规则数组`); continue; }
      list.forEach((rule, i) => {
        if (!isRec(rule)) { p.push(`${at}：world.${name}[${i}] 不是对象`); return; }
        if (rule.when != null && !isRec(rule.when)) p.push(`${at}：world.${name}[${i}].when 要是对象`);
        if (rule.return == null || !['string', 'object'].includes(typeof rule.return)) p.push(`${at}：world.${name}[${i}].return 要是字符串或对象`);
        // after：本次运行里出现过这样一次调用之后，这条规则才生效（写后读回的作者版）。放在它前面的规则先匹配——被挡住的 after 规则等于没写
        if (rule.after != null) {
          if (!isRec(rule.after) || typeof rule.after.tool !== 'string' || rule.after.tool === '') p.push(`${at}：world.${name}[${i}].after 要是对象 { tool, args? }（tool 写工具名，args 可省略）`);
          else {
            if (!declared.has(String(rule.after.tool))) p.push(`${at}：world.${name}[${i}].after 的 ${String(rule.after.tool)} 不在 ${agent.id} 的工具清单里`);
            if (rule.after.args != null && !isRec(rule.after.args)) p.push(`${at}：world.${name}[${i}].after.args 要是对象`);
            const shadowed = list.slice(0, i).findIndex((prev): boolean => {
              if (!isRec(prev) || prev.after != null) return false;
              if (prev.when == null) return true;
              if (rule.when == null) return false;
              return JSON.stringify(prev.when) === JSON.stringify(rule.when);
            });
            if (shadowed >= 0) p.push(`${at}：world.${name}[${i}] 带 after，但前面的第 ${shadowed + 1} 条规则已经把同样的调用都接走了——它永远轮不到；after 规则要写在前面`);
          }
        }
        // external（V1.23）：这条 after 规则声明的是外部改动（并发修改、shell、别的程序改的文件）——不管触发它的调用成没成都生效，并压过世界已知的文件内容；
        // 没标的 after 规则只认成功的调用，也不压过已知内容（补丁打不上之后，不得读到 after 规则写死的新值）
        if (rule.external != null) {
          if (rule.external !== true) p.push(`${at}：world.${name}[${i}].external 只能是 true`);
          if (rule.after == null) p.push(`${at}：world.${name}[${i}].external 只能跟 after 一起写（声明这条 after 规则描述的是外部改动）`);
        }
      });
    }
  }
  if (caseDef.maxTurns != null && !(typeof caseDef.maxTurns === 'number' && Number.isInteger(caseDef.maxTurns) && caseDef.maxTurns > 0)) {
    p.push(`${at}：maxTurns 要是正整数`);
  }
  if (caseDef.vars != null && !isRec(caseDef.vars)) p.push(`${at}：vars 要是对象`);
  for (const key of agent.contract.requiredVars ?? []) {
    const given = isRec(caseDef.vars) ? caseDef.vars[key] : undefined;
    if (given == null || given === '') p.push(`${at}：没给 ${key}（${agent.id} 的每条用例都必须自己给）`);
  }

  const ref = recAt(caseDef, 'reference');
  p.push(...turnProblems(at, 'reference.turns（参考轨迹）', ref?.turns, callable, agent));

  const checks = arr(caseDef.checks);
  // 每条判据的序号 / 名字 / id：反例的目标判据靠它们对上
  const checkRefs: Array<{ index: number; name: string; id: string }> = [];
  if (checks == null || checks.length === 0) p.push(`${at}：checks 要是非空数组——一条判定都没有的用例永远不会失败`);
  else {
    const names = new Set(CHECK_NAMES());
    const ids = new Set<string>();
    const problemsOf = (raw: unknown, where: string): string[] => {
      const out: string[] = [];
      if (!isRec(raw) || typeof raw.name !== 'string') return [`${at}：${where} 要有 name`];
      const ref = raw as unknown as CheckRef;
      if (!names.has(ref.name)) { out.push(`${at}：判据 ${ref.name} 没有登记过。有的是：${[...names].join('、')}`); return out; }
      const args = ref.args == null ? {} : ref.args;
      if (!isRec(args)) return [...out, `${at}：${where}（${ref.name}）的 args 要是对象`];
      const rule = TOOL_PARAMS.find(([n]) => n === ref.name);
      if (rule != null) {
        for (const t of rule[1](args)) {
          if (typeof t === 'string' && t !== '' && !declared.has(t)) out.push(`${at}：判据 ${ref.name} 点名的工具 ${t} 不在 ${agent.id} 的工具清单里`);
        }
      }
      // dropped_calls 数的是被循环丢掉的调用：每轮执行全部调用、未声明工具不再问一遍、也没有收尾工具的 agent 丢不了任何调用——这种档案上它永远不会失败。
      // 有收尾工具的会丢：收尾工具之后的调用这一轮就不执行了（core 的 ask_user 后面还跟着别的调用时）
      const protocol = agent.contract.protocol;
      const canDrop = protocol?.firstCallOnly !== false || reasksOnUnknown(protocol) || (Array.isArray(protocol?.stopTools) && protocol.stopTools.length > 0);
      if (ref.name === 'dropped_calls' && !canDrop) out.push(`${at}：判据 dropped_calls 用在每轮执行全部调用的 agent 上（firstCallOnly: false，未声明工具也不再问一遍，也没有收尾工具）——没有调用会被丢掉，这条判据永远不会失败`);
      // any_of 的子判据按同样的规矩逐条校验
      if (ref.name === 'any_of') {
        const subs = arr(args.of);
        if (subs == null || subs.length === 0) out.push(`${at}：${where} 的 any_of 要给非空的 of（子判据数组）`);
        else subs.forEach((sub, k) => { out.push(...problemsOf(sub, `${where}.of[${k}]`)); });
      }
      return out;
    };
    checks.forEach((raw, i) => {
      if (!isRec(raw) || typeof raw.name !== 'string') { p.push(`${at}：checks[${i}] 要有 name`); return; }
      const ref = raw as unknown as CheckRef;
      if (ref.id != null && (typeof ref.id !== 'string' || ref.id === '')) p.push(`${at}：checks[${i}] 的 id 要是非空字符串`);
      if (ref.id != null && ref.id !== '') {
        if (ids.has(ref.id)) p.push(`${at}：checks[${i}] 的 id 重复：${ref.id}`);
        ids.add(ref.id);
      }
      checkRefs.push({ index: i, name: ref.name, id: ref.id ?? '' });
      p.push(...problemsOf(raw, `checks[${i}]`));
    });
  }
  // mutationNotes 的键要是真实存在的变异 id——写给一个不存在的变异的说明等于没写
  if (isRec(caseDef.mutationNotes)) {
    for (const key of Object.keys(caseDef.mutationNotes)) if (!MUTATION_IDS.includes(key)) p.push(`${at}：mutationNotes 里的 ${key} 不是变异 id（有的是：${MUTATION_IDS.join('、')}）`);
  }
  // probeNotes 同理（V1.17）：键要是真实存在的探针 id
  if (isRec(caseDef.probeNotes)) {
    for (const key of Object.keys(caseDef.probeNotes)) if (!PROBE_IDS.includes(key)) p.push(`${at}：probeNotes 里的 ${key} 不是探针 id（有的是：${PROBE_IDS.join('、')}）`);
  }

  // 反例：每条用例至少一条——自动变异只会触发结构性判据（调没调、入参全不全），行为判据有没有牙只能靠反例证明。
  // 每条反例还要声明目标判据：只是被别的判据拦下，不证明它要抓的那种坏行为被认了出来。
  const negs = arr(caseDef.negatives);
  if (negs == null || negs.length === 0) p.push(`${at}：缺 negatives（反例）——至少写一条这条用例要抓的坏行为轨迹`);
  else negs.forEach((n, i) => {
    if (!isRec(n) || !nonEmpty(n.title)) { p.push(`${at}：negatives[${i}] 要有 title（这份坏轨迹代表哪种失败）`); return; }
    const where = `negatives[${i}]（${String(n.title)}）`;
    p.push(...turnProblems(at, `${where}.turns`, n.turns, callable, agent));
    p.push(...resolveTargets(n.expectedFailedChecks, checkRefs, at, where).problems);
    // V1.17 起也认探针 id：反例演示的坏行为对应某个严格探针时，由它作证
    if (n.covers != null && (!Array.isArray(n.covers) || !n.covers.every((id): id is string => typeof id === 'string' && (MUTATION_IDS.includes(id) || PROBE_IDS.includes(id))))) {
      p.push(`${at}：${where} 的 covers 要是变异 id 或探针 id 的数组（变异：${MUTATION_IDS.join('、')}；探针：${PROBE_IDS.join('、')}）`);
    }
  });
  return p;
}

export function modelProblems(model: unknown): string[] {
  const p: string[] = [];
  if (!isRec(model)) return ['模型登记不是对象'];
  const at = model.id != null ? String(model.id) : '(无 id)';
  if (typeof model.id !== 'string' || !MODEL_ID.test(model.id)) p.push(`${at}：id 要是小写字母、数字、点与连字符`);
  if (model.id === 'oracle') p.push('oracle 是保留字（参考轨迹回放器），不能登记成模型');
  if (model.provider !== 'openai-compat') p.push(`${at}：provider 只认 openai-compat`);
  if (typeof model.baseUrl !== 'string' || !/^https?:\/\//.test(model.baseUrl)) p.push(`${at}：baseUrl 要以 http(s):// 开头`);
  if (!nonEmpty(model.model)) p.push(`${at}：缺 model（供应商那边的模型名）`);
  if (model.apiKeyEnv != null && (typeof model.apiKeyEnv !== 'string' || !ENV_NAME.test(model.apiKeyEnv))) {
    p.push(`${at}：apiKeyEnv 只能是环境变量的名字（大写字母、数字、下划线）——这里绝不放密钥本身`);
  }
  if (isRec(model.requestDefaults)) p.push(...extrasProblems(`${at}：requestDefaults`, model.requestDefaults));
  else if (model.requestDefaults != null) p.push(`${at}：requestDefaults 要是对象`);
  return p;
}

export function registryProblems(registry: unknown): string[] {
  const p: string[] = [];
  const models = isRec(registry) ? arr(registry.models) : null;
  if (models == null) return ['registry.json 要有 models 数组'];
  const seen = new Set<string>();
  for (const m of models) {
    p.push(...modelProblems(m));
    if (isRec(m) && typeof m.id === 'string') {
      if (seen.has(m.id)) p.push(`模型 id 重复：${m.id}`);
      seen.add(m.id);
    }
  }
  return p;
}

// ---------- 校验通过才断言：类型断言只发生在这一处 ----------
export interface Parsed<T> { value: T; problems: string[] }

export function parseAgent(raw: unknown): Parsed<Agent> {
  return { value: raw as Agent, problems: agentProblems(raw) };
}
export function parseCase(raw: unknown, agent: Agent): Parsed<CaseDef> {
  return { value: raw as CaseDef, problems: caseProblems(raw, agent) };
}
export function parseRegistry(raw: unknown): Parsed<Registry> {
  return { value: raw as Registry, problems: registryProblems(raw) };
}
