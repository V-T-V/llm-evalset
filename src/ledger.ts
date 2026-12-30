// src/ledger.ts — 请求流水账（V1.8-02）：每一次真实 HTTP 尝试各记一行，追加写、从不覆盖。
// 此前整次运行的请求数与用量是从各轮次的最终结果里加出来的：同一轮次被中断后重跑，轨迹文件被覆盖，
// 前一段发过的请求就从账上消失（V1.8-01：请求预算可以被打穿）；在途被硬杀的请求、用量未知的尝试更是无处可查。
// 现在：发请求之前先追加一行 sent（序号、哪一轮次、第几次尝试），拿到结果再追加一行 result（结果、耗时、用量）。
// 恢复以 sent 行为准——发了没结果的按"发出去了、结果不明"计（不漏记）；被硬杀截断的半行同样算数（不默认为零消耗）。
// 被预算拒绝的那一次追加一行 denied（不消耗，但要留账：被硬杀之后次数仍然查得到）；退避等待中被叫停、取消的那次重试
// 追加一行 skipped（同样没有发出去）。
// 流水账里只有序号、轮次位置、结果码、耗时与用量——请求头不经过这里，密钥不可能落盘。
import fs from 'node:fs';
import path from 'node:path';
import type { RunSegment, Usage } from './types.ts';

export const LEDGER_FILE = 'requests.jsonl';

/** 一次尝试的结果：ok = 拿到了 2xx 响应；其余是未定原因码 */
export type AttemptOutcome = 'ok' | 'http' | 'timeout' | 'network' | 'parse' | 'empty' | 'provider' | 'internal';

/** 哪一轮次的第几次尝试（轮次 = 模型 × agent × 用例 × 重复序号） */
export interface AttemptSlot { model: string; agent: string; caseId: string; trial: number }
/** 轮次里的第几轮模型调用（turn）与这一轮的第几次尝试（attempt，重试递增） */
export interface AttemptPos { turn: number; attempt: number }

interface SentRec extends AttemptSlot, AttemptPos { kind: 'sent'; seq: number; segment: string; at: string }
interface ResultRec extends AttemptSlot, AttemptPos { kind: 'result'; seq: number; segment: string; at: string; outcome: AttemptOutcome; status: number | null; latencyMs: number; usage: Usage | null; message: string }
interface DeniedRec extends AttemptSlot, AttemptPos { kind: 'denied'; segment: string; at: string; reason: string }
interface SkippedRec extends AttemptSlot, AttemptPos { kind: 'skipped'; segment: string; at: string; reason: string }
export type LedgerRec = SentRec | ResultRec | DeniedRec | SkippedRec;

/** 指向一次尝试的最小引用：说清"哪一次"——历史未知发生在哪个模型、哪一段、哪一轮次。
 *  duplicate = 这一行 sent 的序号前面已经有过（两个进程同时给同一个运行记账）：请求确实发出去了，算一次、用量未知 */
export interface AttemptRef { seq: number | null; segment: string; model: string; agent: string; caseId: string; trial: number; turn: number; attempt: number; outcome: AttemptOutcome | 'in-flight' | 'partial' | 'legacy' | 'duplicate' }

export interface LedgerTally { attempts: number; unknown: number; denied: number; skipped: number }
export interface SegmentTally { sent: number; denied: number; skipped: number }

export interface LedgerSummary {
  /** 没有流水账文件：V1.8 之前的结果，或 oracle 回放这类不发请求的运行 */
  legacy: boolean;
  /** 文件里出现过的最大序号（新进程从它之后接着编） */
  maxSeq: number;
  /** 发出去的尝试数：sent 行数，含发出后没有结果的、含被截断的 sent 半行、含序号重复的行 */
  attempts: number;
  /** 其中有结果行的 */
  complete: number;
  /** 发出去了但没有结果（在途被硬杀），或结果行被截断，或序号与前面的重复 */
  incomplete: AttemptRef[];
  /** 被截断的半行数（不算坏数据：硬杀的痕迹，照实报） */
  partialLines: number;
  /** 根本不是流水的行 */
  badLines: number;
  /** 被预算拦下、没有发出去的请求数 */
  denied: number;
  /** 退避等待中被叫停而取消的重试数（没有发出去） */
  skipped: number;
  /** 用量未知的尝试：没报用量、失败响应、发出后没有结果、序号重复 */
  unknown: AttemptRef[];
  /** 序号重复的 sent 行（V1.9-04）：哪个序号、一共出现几次。此前读账时 Map 按序号吞掉重复行——账面只计 1、模型计数却是 2 */
  duplicates: Array<{ seq: number; count: number }>;
  /** 已知用量的逐条（哪个模型、多少）——费用按各模型自己的单价折算要用它 */
  usages: Array<{ model: string; usage: Usage }>;
  byModel: Record<string, LedgerTally>;
  bySegment: Record<string, SegmentTally>;
}

const MESSAGE_MAX = 160;
const emptySummary = (): LedgerSummary => ({ legacy: true, maxSeq: 0, attempts: 0, complete: 0, incomplete: [], partialLines: 0, badLines: 0, denied: 0, skipped: 0, unknown: [], duplicates: [], usages: [], byModel: {}, bySegment: {} });
/** 序号重复的行数（每个重复的序号，出现几次就多算几减一行） */
export const duplicateLines = (s: Pick<LedgerSummary, 'duplicates'>): number => s.duplicates.reduce((n, d) => n + d.count - 1, 0);
const field = (line: string, name: string): string => new RegExp(`"${name}":"([^"]*)"`).exec(line)?.[1] ?? '';
/** 半行里的数字字段：只有后面跟着逗号（字段写完了）才信——"seq":12 被截成 "seq":1 不能记到第 1 次尝试头上 */
const numOf = (line: string, name: string): number | null => { const m = new RegExp(`"${name}":(-?\\d+),`).exec(line); return m?.[1] == null ? null : Number(m[1]); };
const KINDS = ['sent', 'result', 'denied', 'skipped'] as const;
const isKind = (rec: unknown): rec is LedgerRec => {
  if (rec == null || typeof rec !== 'object') return false;
  const r = rec as Record<string, unknown>;
  return (r.kind === 'sent' || r.kind === 'result' || r.kind === 'denied' || r.kind === 'skipped') && typeof r.model === 'string' && typeof r.agent === 'string' && typeof r.caseId === 'string'
    && typeof r.segment === 'string' && typeof r.trial === 'number' && typeof r.turn === 'number' && typeof r.attempt === 'number'
    && (r.kind !== 'sent' && r.kind !== 'result' || typeof r.seq === 'number');
};

/** 读一本流水账。纯读、不写盘：重复读多少次合计都一样（幂等）。 */
export function readLedger(dir: string): LedgerSummary {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, LEDGER_FILE), 'utf8'); } catch { return emptySummary(); }
  const s: LedgerSummary = { ...emptySummary(), legacy: false };
  const sent = new Map<number, SentRec>();
  const results = new Map<number, ResultRec>();
  /** 序号重复的 sent 行（V1.9-04）：同一序号的第一行照常算，后面每一行各算一次发出、用量未知——不再被 Map 悄悄吞掉 */
  const dupSent: SentRec[] = [];
  /** 被截断的 sent（或看不出是什么的半行）：算一次发出、结果不明 */
  const partialSent: Array<{ seq: number | null; slot: AttemptSlot; segment: string; pos: AttemptPos }> = [];
  /** 被截断的 result：它那次 sent 已经算过，只是结果不明 */
  const partialResult = new Set<number>();
  const tally = (slot: AttemptSlot, segment: string, kind: 'sent' | 'denied' | 'skipped'): void => {
    const m = s.byModel[slot.model] ?? { attempts: 0, unknown: 0, denied: 0, skipped: 0 };
    const g = s.bySegment[segment] ?? { sent: 0, denied: 0, skipped: 0 };
    if (kind === 'denied') { m.denied += 1; g.denied += 1; } else if (kind === 'skipped') { m.skipped += 1; g.skipped += 1; } else { m.attempts += 1; g.sent += 1; }
    s.byModel[slot.model] = m;
    s.bySegment[segment] = g;
  };
  const refOf = (rec: SentRec | ResultRec, seq: number | null, outcome: AttemptRef['outcome']): AttemptRef =>
    ({ seq, segment: rec.segment, model: rec.model, agent: rec.agent, caseId: rec.caseId, trial: rec.trial, turn: rec.turn, attempt: rec.attempt, outcome });

  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let rec: unknown = null;
    try { rec = JSON.parse(line); } catch { rec = null; }
    if (isKind(rec)) {
      if (rec.kind === 'sent') { s.maxSeq = Math.max(s.maxSeq, rec.seq); if (sent.has(rec.seq)) dupSent.push(rec); else sent.set(rec.seq, rec); }
      else if (rec.kind === 'result') { results.set(rec.seq, rec); s.maxSeq = Math.max(s.maxSeq, rec.seq); }
      else if (rec.kind === 'denied') s.denied += 1;
      else s.skipped += 1;
      if (rec.kind !== 'result') tally(rec, rec.segment, rec.kind);
      continue;
    }
    // 不是完整的行：上一个进程被硬杀截断在半行（之后别的进程补过换行，所以它不一定在文件末尾）。
    // 半行不能默认为零消耗
    if (!line.trimStart().startsWith('{')) { s.badLines += 1; continue; }
    s.partialLines += 1;
    const seq = numOf(line, 'seq');
    if (seq != null) s.maxSeq = Math.max(s.maxSeq, seq);
    const slot: AttemptSlot = { model: field(line, 'model'), agent: field(line, 'agent'), caseId: field(line, 'caseId'), trial: numOf(line, 'trial') ?? 0 };
    const segment = field(line, 'segment');
    const pos: AttemptPos = { turn: numOf(line, 'turn') ?? 0, attempt: numOf(line, 'attempt') ?? 0 };
    // kind 也可能被截在半截：按前缀认，只剩一个候选就是它；一个字没写、或者只写了 "s"（分不清 sent / skipped）→ 按 sent 算——
    // 保守：算一次发出、结果不明。截断的 result 行（"re…"）不再被当成多出来的一次 sent（独立审查 M-1）
    const kindRaw = /"kind":"([a-z]*)/u.exec(line)?.[1] ?? '';
    const candidates = KINDS.filter((k) => k.startsWith(kindRaw));
    const kind = candidates.length === 1 ? candidates[0] : 'sent';
    if (kind === 'denied') { s.denied += 1; tally(slot, segment, 'denied'); continue; }
    if (kind === 'skipped') { s.skipped += 1; tally(slot, segment, 'skipped'); continue; }
    // 截断的 result：序号写全了就把它对应的那次 sent 标成"结果不明"；序号本身被截断就对不上任何一次，只算一条半行
    if (kind === 'result') { if (seq != null) partialResult.add(seq); continue; }
    partialSent.push({ seq, slot, segment, pos });
    tally(slot, segment, 'sent');
  }
  for (const [seq, r] of sent) {
    const result = results.get(seq);
    if (result != null && !partialResult.has(seq)) {
      s.complete += 1;
      if (result.usage != null && result.usage.unknown !== true) s.usages.push({ model: r.model, usage: result.usage });
      else s.unknown.push(refOf(result, seq, result.outcome));
      continue;
    }
    const ref = refOf(r, seq, result == null ? 'in-flight' : 'partial');
    s.incomplete.push(ref);
    s.unknown.push(ref);
  }
  for (const p of partialSent) {
    const ref: AttemptRef = { seq: p.seq, segment: p.segment, model: p.slot.model, agent: p.slot.agent, caseId: p.slot.caseId, trial: p.slot.trial, turn: p.pos.turn, attempt: p.pos.attempt, outcome: 'partial' };
    s.incomplete.push(ref);
    s.unknown.push(ref);
  }
  for (const d of dupSent) {
    const ref = refOf(d, d.seq, 'duplicate');
    s.incomplete.push(ref);
    s.unknown.push(ref);
  }
  // 发出去的次数按行数算（含序号重复的行）：与逐模型、逐段的计数同一个口径
  s.attempts = sent.size + partialSent.length + dupSent.length;
  const dupCount = new Map<number, number>();
  for (const d of dupSent) dupCount.set(d.seq, (dupCount.get(d.seq) ?? 1) + 1);
  s.duplicates = [...dupCount].sort((a, b) => a[0] - b[0]).map(([seq, count]) => ({ seq, count }));
  for (const u of s.unknown) { const m = s.byModel[u.model]; if (m != null) m.unknown += 1; }
  const bySeq = (a: AttemptRef, b: AttemptRef): number => (a.seq ?? 0) - (b.seq ?? 0);
  s.incomplete.sort(bySeq);
  s.unknown.sort(bySeq);
  return s;
}

/** 追加式写入器。一个进程一段用一个；序号从盘上已有的最大序号之后接着编（续跑不重复）。
 *  "只有一个进程在写"不再靠假设（V1.9-04）：每次记账之前核一遍盘上的字节数——多出来或少掉了，就是别的进程也在往这本账上写，当场报错、不再往下记。 */
export class RequestLedger {
  private fd: number | null = null;
  private next = 1;
  /** 本进程这一段已经写过 result 行的序号（同一个序号只留一行） */
  private readonly written = new Set<number>();
  private readonly file: string;
  /** 盘上这本账应当有多少字节：构造时已有的 + 本进程写出去的 */
  private expected = 0;
  readonly dir: string;
  readonly segment: string;
  /** 本进程这一段落盘的 sent / denied / skipped 行数（收尾写 segments.jsonl 用；与读回来的一致） */
  readonly tally: SegmentTally = { sent: 0, denied: 0, skipped: 0 };

  constructor(dir: string, segment: string) {
    this.dir = dir;
    this.segment = segment;
    this.file = path.join(dir, LEDGER_FILE);
    try {
      const prev = fs.readFileSync(this.file, 'utf8');
      // 上一个进程可能被硬杀截断在半行：序号接在它后面，先补一个换行，新行不会粘在坏行上
      this.next = readLedger(dir).maxSeq + 1;
      this.fd = fs.openSync(this.file, 'a');
      const fix = prev !== '' && !prev.endsWith('\n');
      if (fix) fs.writeSync(this.fd, '\n', null, 'utf8');
      this.expected = Buffer.byteLength(prev) + (fix ? 1 : 0);
    } catch { /* 文件还不存在：第一次写的时候再开 */ }
  }

  /** 发请求之前调用（预算已扣减之后）：返回这次尝试的序号。别的进程写过这本账就报错——手里的"下一个序号"已经不可信，不再分配 */
  sent(slot: AttemptSlot, pos: AttemptPos): number {
    this.alone();
    const seq = this.next;
    this.next += 1;
    this.tally.sent += 1;
    this.append({ kind: 'sent', seq, segment: this.segment, ...slot, ...pos, at: new Date().toISOString() } satisfies SentRec);
    return seq;
  }

  /** 拿到结果（成功或任何未定）之后调用。usage 为 null = 这一次拿不到用量。
   *  同一个序号只留一行 result（独立审查 M-7）：成功路径上记账出了错，提供方会补记一次"程序出错、用量未知"——
   *  第一次已经把行写出去了（写完才报错）就不重复写；第一次没写出来（写之前就报错）补记的那一行照写 */
  result(seq: number, slot: AttemptSlot, pos: AttemptPos, info: { outcome: AttemptOutcome; status: number | null; latencyMs: number; usage: Usage | null; message?: string }): void {
    if (this.written.has(seq)) return;
    this.append({ kind: 'result', seq, segment: this.segment, ...slot, ...pos, at: new Date().toISOString(), outcome: info.outcome, status: info.status,
      latencyMs: info.latencyMs, usage: info.usage, message: (info.message ?? '').slice(0, MESSAGE_MAX) } satisfies ResultRec);
    this.written.add(seq);
  }

  /** 被预算拦下、没有发出去的请求 */
  denied(slot: AttemptSlot, pos: AttemptPos, reason: string): void {
    this.tally.denied += 1;
    this.append({ kind: 'denied', segment: this.segment, ...slot, ...pos, at: new Date().toISOString(), reason: reason.slice(0, MESSAGE_MAX) } satisfies DeniedRec);
  }

  /** 退避等待中被叫停而取消的重试：没有发出去 */
  skipped(slot: AttemptSlot, pos: AttemptPos, reason: string): void {
    this.tally.skipped += 1;
    this.append({ kind: 'skipped', segment: this.segment, ...slot, ...pos, at: new Date().toISOString(), reason: reason.slice(0, MESSAGE_MAX) } satisfies SkippedRec);
  }

  close(): void {
    if (this.fd == null) return;
    const fd = this.fd;
    this.fd = null;
    try { fs.closeSync(fd); } catch { /* 已关 */ }
  }

  private append(rec: LedgerRec): void {
    const line = `${JSON.stringify(rec)}\n`;
    const fd = this.alone();
    fs.writeSync(fd, line, null, 'utf8');
    this.expected += Buffer.byteLength(line);
  }

  /** 账本只有本进程在写吗：打开（还没有就建一个空的）并核对盘上的字节数——多出来或少掉了，都是别的进程写过的痕迹。返回打开的句柄 */
  private alone(): number {
    if (this.fd == null) this.fd = fs.openSync(this.file, 'a');
    const fd = this.fd;
    const size = fs.fstatSync(fd).size;
    if (size !== this.expected) throw new Error(FOREIGN_WRITER(size, this.expected));
    return fd;
  }
}

const FOREIGN_WRITER = (size: number, expected: number): string =>
  `请求流水账被别的进程写过（盘上 ${size} 字节，本进程记的是 ${expected} 字节）——同一个运行同一时刻只许一个进程写，本进程不再往下记（序号会重复）`;

/** 用量未知的占位：请求次数是准的，token 与费用无从入账 */
export const UNKNOWN_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0, unknown: true };
/** 被 4xx 拒掉的请求：服务端没有跑模型，不产生用量——这是已知的零，不是未知 */
export const REJECTED_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, reasoningTokens: 0 };

/** 流水账与逐轮结果、分段的交叉核对（V1.8-02）：有出入就说在哪。run 是收尾后写下的 run.json（或重建的）。
 *  逐轮结果的请求数合计 ≤ 流水账是正常的（重跑覆盖了旧轨迹）；反过来就是流水账少了行——按异常报，预算取两者里较大的（保守）。
 *  分段记录只核对已经收尾（endedAt）或补记过（closedAt）的段，且逐段对流水账里归它的 sent 行数——
 *  开着的段（被硬杀停在"开了没关"）里的请求数是开段时的占位 0，不是出入（独立审查 I-2：此前硬杀过的运行一律误报"账目异常"）。
 *  含 V1.8 之前旧段的运行（段记录带 legacyPrior）：旧段发过的请求流水账里没有，"对不上"是意料之中，不报。 */
export function ledgerProblems(dir: string, run: { requests?: number; budgetDenied?: number; segments?: RunSegment[] }, trials: Array<{ metrics?: { requests?: number } }>): string[] {
  const s = readLedger(dir);
  if (s.legacy) return [];
  const problems: string[] = [];
  // 序号重复：两个进程同时给这个运行记过账。明确报出来，不按 Map 吞掉后的数蒙混过去（V1.9-04）
  if (s.duplicates.length > 0) problems.push(`请求流水账里有 ${duplicateLines(s)} 行的序号与前面的重复（${s.duplicates.map((d) => `第 ${d.seq} 号×${d.count}`).join('、')}）：两个进程同时给这个运行记过账——序号不再唯一；请求数按行数计，重复的那几行按用量未知计`);
  const fromTrials = trials.reduce((n, t) => n + (t.metrics?.requests ?? 0), 0);
  const legacyHistory = (run.segments ?? []).some((x) => x.legacyPrior === true);
  const conservative = Math.max(s.attempts, fromTrials);
  if (fromTrials > s.attempts && !legacyHistory) problems.push(`逐轮结果的请求数合计 ${fromTrials} 多于流水账的 ${s.attempts} 次：流水账少了行（文件被截或被改过）——按 ${fromTrials} 次保守计`);
  for (const seg of run.segments ?? []) {
    if (seg.endedAt == null && seg.closedAt == null) continue;
    // V1.8 之前的旧段：数字来自落盘的轮次，流水账里没有归它的行——不比
    if (legacyHistory && s.bySegment[seg.startedAt] == null) continue;
    const sent = s.bySegment[seg.startedAt]?.sent ?? 0;
    if (seg.requests !== sent) problems.push(`分段记录里 ${seg.startedAt} 这一段记的请求数 ${seg.requests} 与流水账归这一段的 ${sent} 次不一致`);
  }
  if (!legacyHistory && run.requests != null && run.requests !== conservative) problems.push(`run.json 记的请求数 ${run.requests} 与账目对不上（流水账 ${s.attempts} 次、逐轮合计 ${fromTrials} 次）`);
  if (run.budgetDenied != null && run.budgetDenied !== s.denied) problems.push(`run.json 记的被拒 ${run.budgetDenied} 次与流水账的 ${s.denied} 次不一致`);
  return problems;
}
