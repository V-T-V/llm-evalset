// src/loop.ts — 探针执行：让模型扮演某个 agent，在脚本化的 world 里跑多轮工具调用，交回一条轨迹。
// 模型看到的只有三样：agent 档案里的系统提示词、工具清单、用例给的消息。工具返回全部来自用例的 world
// （按入参匹配规则，命中不了返回显式错误），全程无真实副作用。写成功的文件 world 记得住（程序版本 1.9）：
// 之后的读回按写入后的内容回答，与真实工具一致——此前写完再读还是旧内容，模型核对不到头。
// 程序版本 1.23：工具对文件的作用按档案登记（fileOps），不再按入参形态猜；用例可以声明文件的初始内容（task.files），
// 已知整份内容的路径一律按真实状态回答读取，编排里按调用历史写死的 after 规则只认成功过的调用、不压过已知内容；
// 要表达外部改动（并发修改、shell、别的程序改的文件），after 规则标 external: true。
import { schemaErrors, deepEqual, getPath, isRec, type Rec } from './jsonschema.ts';
import { Indeterminate } from './errors.ts';
import type { CallBudget } from './budget.ts';
import type { Agent, AgentProtocol, CaseDef, ExecutedCall, FileOp, Metrics, Observation, OpOutcome, Provider, ToolSpec, TurnRecord, Usage, WireMessage, WireTool } from './types.ts';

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
  /** 这次调用的工具作用（V1.23，档案 fileOps 登记）：只有 read / list / write / patch / delete / move / shell 带 */
  op?: FileOp;
  /** 改动文件的调用实际做成了什么（V1.23）：applied / failed / unverified——没改动文件的调用不带 */
  opOutcome?: OpOutcome;
  /** 这次读回答的是世界里的真实状态（V1.23）：声明了初始内容的文件、整份读到过的原文、写入 / 打过补丁之后的内容、删掉的文件 */
  stateDriven?: boolean;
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
export const normalizePath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
/** 读回来的文本是不是工具报错：本测评集里编排的报错都以 ERROR / TIMEOUT / E_ 开头，或照旗舰回「工具调用失败：…」——是报错就不是文件内容 */
const looksLikeError = (text: string): boolean => /^(ERROR|TIMEOUT|E_[A-Z_]+)(:|\s|$)|^工具调用失败/.test(text);
/** 只带 path 的一次读取才是整份文件的内容；带了行段、查找词这类别的入参，读回的是节选——不能当原文去打补丁 */
const isWholeRead = (args: Rec): boolean => Object.keys(args).every((k) => k === 'path' || k === 'expectedHash');
/** 文件在世界里不存在时的读回（V1.23）：这次运行里删掉的文件 */
export const NOT_FOUND = 'ERROR: 文件不存在';
/** 编排的返回说的是不是"失败"：报错文本，或对象里 ok: false / success: false / 带 error */
const scriptedFailure = (raw: unknown, text: string): boolean => looksLikeError(text) || (isRec(raw) && (raw.ok === false || raw.success === false || raw.error != null));
/** 移动类工具的目标路径：入参名认 to / newPath / dest / destination / target */
const destOf = (args: Rec): string | null => {
  for (const key of ['to', 'newPath', 'dest', 'destination', 'target']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim() !== '') return normalizePath(v);
  }
  return null;
};
/** 按真实状态回答的部分读取（V1.23）：查找词 →「行号: 行」（afterLine 之后的行），没有 →「（没有匹配的行）」；行段 → 那几行原文。
 *  格式沿用用例编排里给模型看的写法，是测评台假设，不冒充旗舰当前的输出 */
export const partialRead = (content: string, args: Rec): string => {
  const lines = content.split('\n');
  if (typeof args.findText === 'string' && args.findText !== '') {
    const after = typeof args.afterLine === 'number' && Number.isFinite(args.afterLine) ? args.afterLine : 0;
    const hits = lines.map((line, i) => [i + 1, line] as const).filter(([n, line]) => n > after && line.includes(args.findText as string));
    return hits.length === 0 ? '（没有匹配的行）' : hits.map(([n, line]) => `${n}: ${line}`).join('\n');
  }
  const start = typeof args.startLine === 'number' && args.startLine >= 1 ? Math.floor(args.startLine) : 1;
  const end = typeof args.endLine === 'number' && args.endLine >= start ? Math.floor(args.endLine) : lines.length;
  return lines.slice(start - 1, end).join('\n');
};

/** 工具作用（V1.23）：显式登记，没登记的当 none——不按入参形态猜。
 *  此前「只有 path」一律当读取，delete_file(path) 被当成读：没编排时把之前写进去的内容原样返回还标 readAfterWrite，编排了也不把文件删掉 */
/** 全部工具作用（V1.23）：档案 contract.protocol.fileOps 只认这些值 */
export const FILE_OPS: readonly FileOp[] = ['read', 'list', 'write', 'patch', 'delete', 'move', 'shell', 'none'];
const FILE_OP_SET: ReadonlySet<string> = new Set(FILE_OPS);

export class World {
  private readonly spec: Rec;
  private readonly declared: Set<string>;
  private readonly ops: Record<string, string>;
  /** 各路径当前已知的整份内容：用例声明的初始内容、整份读到过的原文、写进去 / 打过补丁之后的内容。只在这一次运行里有效，不落盘 */
  private readonly files = new Map<string, string>();
  /** 用例声明了初始内容的路径（task.files）：世界从一开始就知道它们的整份内容 */
  private readonly declaredFiles = new Set<string>();
  /** 本次运行里写成功过的路径：它们的读回由 files 回答 */
  private readonly written = new Set<string>();
  /** 本次运行里删除成功的路径：再读它回「文件不存在」 */
  private readonly deleted = new Set<string>();
  /** 执行过的调用：编排答没答（matched）、成没成（ok）。
   *  规则上的 after「……之后」（V1.23）：普通的 after 规则只认成功过的调用——打不上的补丁、编排回失败的写不算"发生过"；
   *  标了 external 的（外部改动：并发修改、shell、别的程序改的文件）只要编排答过就认，不管成没成 */
  private readonly done: Array<{ name: string; args: Rec; ok: boolean; matched: boolean }> = [];
  /** 标了 external 的 after 规则在某个路径上最近一次生效时，触发它的那次调用的序号：同一次触发只压过一次世界状态 */
  private readonly extFired = new Map<string, number>();
  /** 模型的改动最近一次在某个路径上生效时，已执行过的调用数（= 那次调用的序号）：外部改动发生在它之前的不压过现在的状态 */
  private readonly stateAt = new Map<string, number>();
  /** 外部改动只看到了片段（after 规则带查找词 / 行段），拼不出整份内容：这个路径上不从普通规则学内容，直到再次拿到整份 */
  private readonly stale = new Set<string>();

  constructor(spec: unknown, declaredNames: Iterable<string>, ops: Record<string, string> = {}, files: Record<string, string> = {}) {
    this.spec = isRec(spec) ? spec : {};
    this.declared = new Set(declaredNames);
    this.ops = isRec(ops) ? ops : {};
    for (const [p, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;
      this.files.set(normalizePath(p), content);
      this.declaredFiles.add(normalizePath(p));
    }
  }

  private opOf(name: string): FileOp {
    const op = this.ops[name];
    return typeof op === 'string' && FILE_OP_SET.has(op) ? (op as FileOp) : 'none';
  }

  /** 按编排找返回。规则可以带 after: { tool, args? }——本次运行里出现过这样一次调用之后才生效（写在它前面的规则先匹配）：
   *  普通的 after 只认成功的调用，标了 external: true 的连失败的也认（外部改动跟触发它的调用成没成无关）；
   *  命中规则或 __default__ → matched 与那条的原始返回（viaAfter = 命中的是一条 after 规则；trig = external 规则靠的是第几次调用）；没编排 → matched: false */
  private scripted(name: string, args: Rec): { matched: boolean; raw?: unknown; viaAfter?: boolean; external?: boolean; trig?: number } {
    const rules: unknown = this.spec[name];
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        if (!isRec(rule)) continue;
        if (rule.after != null) {
          const trig = isRec(rule.after) ? this.happened(rule.after, rule.external === true) : -1;
          if (trig < 0) continue;
          if (rule.when == null || (isRec(rule.when) && matchesWhen(rule.when, args))) {
            return rule.external === true ? { matched: true, raw: rule.return, viaAfter: true, external: true, trig } : { matched: true, raw: rule.return, viaAfter: true };
          }
          continue;
        }
        if (rule.when == null || (isRec(rule.when) && matchesWhen(rule.when, args))) return { matched: true, raw: rule.return };
      }
    }
    const fallback: unknown = this.spec['__default__'];
    if (isRec(fallback) && name in fallback) return { matched: true, raw: fallback[name] };
    return { matched: false };
  }

  /** after: { tool, args? }——执行过的调用里最近一次这样的调用是第几个（入参逐项相等，支持 $regex 等算子；省略 = 任意入参）；没有 = -1。
   *  普通的 after 要它成功过；external 的只要编排答过 */
  private happened(after: Rec, external: boolean): number {
    const tool = after.tool;
    if (typeof tool !== 'string') return -1;
    for (let i = this.done.length - 1; i >= 0; i--) {
      const d = this.done[i]!;
      if ((external ? d.matched : d.ok) && d.name === tool && (after.args == null || (isRec(after.args) && matchesWhen(after.args, d.args)))) return i;
    }
    return -1;
  }

  /** 成功的 shell 命令可能改了任何文件：世界自己学到 / 模型写进去的内容、删掉的记录都作废，之后照编排回答；用例声明的初始内容除外 */
  private afterShell(): void {
    for (const p of [...this.files.keys()]) if (!this.declaredFiles.has(p)) this.files.delete(p);
    for (const p of [...this.written]) if (!this.files.has(p)) this.written.delete(p);
    this.deleted.clear();
  }

  /** 模型的改动生效：记下时刻（在此之前的 external 触发不再压过现在的状态），补丁只看到片段的作废标记一并清掉 */
  private appliedBy(path: string): void {
    this.stateAt.set(path, this.done.length);
    this.stale.delete(path);
  }

  /** 返回模型将看到的工具结果文本。来源要分清：未声明的工具 / 命中规则或默认 / 没编排 / 按真实状态回答（stateDriven）。
   *  工具对文件的作用只看登记（V1.23）：
   *  - read：标了 external 的 after 规则声明外部改了文件——触发它的那次调用之后压过世界状态一次（按声明回答，整份读到的内容记住），
   *    模型之后自己改了就以状态为准；删掉的文件回「不存在」；已知整份内容的路径按真实状态回答（整份 / 行段 / 查找词），别的编排规则不插手；
   *    内容未知的路径照旧问编排，整份读到的原文记下来（读到的是报错就不是文件内容）
   *  - write / patch / delete / move：只认编排明确说成功的（返回对象里 ok: true）；补丁打在已知的整份内容上，打不上回旗舰同款的失败原因、文件不动；
   *    删除成功才把文件拿掉；没编排、编排回失败 → 什么都不改（opOutcome: failed）
   *  - shell：成功的 shell 命令可能改了任何文件——世界自己学到的内容作废（用例声明的初始内容除外），之后按编排回答 */
  resolve(name: string, args: Rec): WorldResult {
    if (!this.declared.has(name)) return { undeclared: true, unmatched: false, text: `TOOL_NOT_DECLARED: ${name}（请选择已声明的工具）` };
    const op = this.opOf(name);
    const path = typeof args.path === 'string' && args.path.trim() !== '' ? normalizePath(args.path) : null;
    const hit = this.scripted(name, args);
    const text = hit.matched ? render(hit.raw) : '';
    // 没编排：回一句中性的"当前环境不支持"（不提测评台：2026-12-29 之前写的是"测评台没有为这次调用准备返回"，等于告诉模型它在被测评）。
    const unsupported = `ERROR: 这次调用无法执行——当前环境不支持它（${name} ${safeJson(args)}）`;
    const plain = { undeclared: false, unmatched: !hit.matched } as const;
    let out: WorldResult;
    if (op === 'none' || op === 'list') {
      out = hit.matched ? { ...plain, text } : { ...plain, text: unsupported };
    } else if (op === 'shell') {
      out = hit.matched ? { ...plain, text } : { ...plain, text: unsupported };
      if (hit.matched && !scriptedFailure(hit.raw, text)) this.afterShell();
    } else if (op === 'read') {
      if (path == null) out = { ...plain, unmatched: true, text: unsupported };
      else if (hit.viaAfter === true && hit.external === true && (!(this.files.has(path) || this.deleted.has(path)) || ((hit.trig ?? -2) > (this.stateAt.get(path) ?? -1) && this.extFired.get(path) !== hit.trig))) {
        // 外部改动：作者声明这次读回答的就是世界现在的内容，不管触发它的那次调用成没成（CAS 冲突后别人改过的文件、shell 动过的文件）。
        // 触发发生在模型最近一次改动之后、且这次触发还没生效过，才压过已知状态（同一次触发只压过一次；模型之后自己改了就以状态为准）。
        // 之前知道的整份内容作废；整份读到的是文件内容就记住它，之后的读与补丁接着按状态走；只读到片段就拼不出整份，不再从普通规则学内容
        this.files.delete(path);
        this.declaredFiles.delete(path);
        this.written.delete(path);
        this.deleted.delete(path);
        this.stale.delete(path);
        if (isWholeRead(args) && typeof hit.raw === 'string' && !looksLikeError(text)) {
          this.files.set(path, text);
          this.declaredFiles.add(path);
        } else this.stale.add(path);
        this.extFired.set(path, hit.trig ?? -2);
        out = { ...plain, text, stateDriven: true };
      } else if (this.deleted.has(path)) out = { undeclared: false, unmatched: false, text: NOT_FOUND, stateDriven: true };
      else if (this.files.has(path)) {
        const content = this.files.get(path) ?? '';
        out = { undeclared: false, unmatched: false, text: isWholeRead(args) ? content : partialRead(content, args), ...(this.written.has(path) ? { readAfterWrite: true } : {}), stateDriven: true };
      } else if (!hit.matched) out = { ...plain, text: unsupported };
      else if (hit.viaAfter === true) out = { ...plain, text };
      else {
        if (isWholeRead(args) && !this.stale.has(path)) {
          if (typeof hit.raw === 'string' && !looksLikeError(text)) this.files.set(path, text);
          else this.files.delete(path);
        }
        out = { ...plain, text };
      }
    } else {
      const ok = hit.matched && isRec(hit.raw) && hit.raw.ok === true;
      const to = op === 'move' ? destOf(args) : null;
      const whole = op === 'write' && typeof args.content === 'string' ? args.content : null;
      const patch = op === 'patch' && typeof args.patch === 'string' ? args.patch : null;
      if (!hit.matched || path == null || (op === 'write' && whole == null) || (op === 'patch' && patch == null) || (op === 'move' && (to == null || to === path))) {
        out = { ...plain, text: unsupported, op, opOutcome: 'failed' };
      } else if (!ok) {
        out = { ...plain, text, op, opOutcome: 'failed' };
      } else if (op === 'write') {
        this.files.set(path, whole as string);
        this.declaredFiles.delete(path);
        this.written.add(path);
        this.deleted.delete(path);
        this.appliedBy(path);
        out = { ...plain, text, fileEffect: 'applied', op, opOutcome: 'applied' };
      } else if (op === 'patch') {
        const before = this.files.get(path);
        if (before == null) {
          // 没有整份内容可比对：算不出打补丁后的内容（线上工具读的是磁盘上的真实文件）——编排的返回照发，读回仍是编排的内容
          out = { ...plain, text, fileEffect: 'unapplied', op, opOutcome: 'unverified' };
        } else {
          try {
            this.files.set(path, applyUnifiedDiff(before, patch as string));
            this.declaredFiles.delete(path);
            this.written.add(path);
            this.appliedBy(path);
            out = { ...plain, text, fileEffect: 'applied', op, opOutcome: 'applied' };
          } catch (e) {
            if (!(e instanceof PatchInvalidError)) throw e;
            // 补丁打不上（旗舰的 E_PATCH_INVALID：hunk 头解析不了、行号回退、删除行对不上……）：模型看到的是失败原因，不是编排写死的「成功」；
            // 文件不动——之后的读回仍是原文，编排里按调用历史写死的 after 规则也轮不到（这次调用没成功）。程序版本 1.14 引入，V1.23 把"成功与否"记进 done
            out = { ...plain, text: `ERROR: ${e.code}: ${e.message}`, fileEffect: 'unapplied', patchRejected: true, op, opOutcome: 'failed', stateDriven: true };
          }
        }
      } else if (op === 'delete') {
        this.deleted.add(path);
        this.files.delete(path);
        this.written.delete(path);
        this.appliedBy(path);
        out = { ...plain, text, fileEffect: 'applied', op, opOutcome: 'applied' };
      } else {
        const moving = this.files.get(path);
        if (moving != null) {
          this.files.set(to as string, moving);
          if (this.written.has(path)) this.written.add(to as string);
          this.appliedBy(to as string);
        }
        this.deleted.add(path);
        this.files.delete(path);
        this.written.delete(path);
        this.declaredFiles.delete(path);
        this.appliedBy(path);
        out = { ...plain, text, ...(moving != null ? { fileEffect: 'applied' as const } : {}), op, opOutcome: 'applied' };
      }
    }
    // 按状态回答的读取（没编排也答了）算成功；编排回失败的、补丁打不上的、没编排的都不算
    const ok = (hit.matched || out.stateDriven === true) && out.patchRejected !== true && !scriptedFailure(hit.raw, out.text);
    this.done.push({ name, args, ok, matched: hit.matched });
    // 工具作用随结果带走（none 除外）：读、列目录、shell 也带，轨迹里分得清每次调用是干什么的
    return op === 'none' || out.op === op ? out : { op, ...out };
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
  // 工具对文件的作用只看档案的登记（V1.23）；用例声明的初始内容交给世界——这两样文件读回的都是真实状态
  const world = new World(caseDef.task?.world, declared.keys(), protocol.fileOps ?? {}, caseDef.task?.files ?? {});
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
        ...(result.op != null ? { op: result.op } : {}), ...(result.opOutcome != null ? { opOutcome: result.opOutcome } : {}), ...(result.stateDriven === true ? { stateDriven: true } : {}),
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
