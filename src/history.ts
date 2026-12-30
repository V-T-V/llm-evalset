// src/history.ts — 历史运行查询（V1.4-06）：扫 results/*/run.json，按时间倒序，可按模型 / agent 过滤。
// 坏结果（JSON 损坏、缺 trials）不算崩：那一行如实标「读不出来」，整条命令仍然退出非零——查不到不是通过。
import fs from 'node:fs';
import path from 'node:path';
import { isRec, type Rec } from './jsonschema.ts';
import { priceNoteOf, runBudgetNote, runStatusLabel, servedLines, unknownAttemptsNote, usageBaseNote } from './report.ts';
import { usdText } from './pricing.ts';
import { RUN_ID, idMismatch, readStart, recoverRun, runDirOrThrow } from './run.ts';
import { sourceRevision } from './revision.ts';
import type { RunRecord } from './types.ts';

export interface RunEntry { runId: string; at: string; run: RunRecord | null; problem: string | null }

export function listRuns(root: string): RunEntry[] {
  const dir = path.join(root, 'results');
  let ids: string[] = [];
  // 只列名字合法的真实目录：readdir 不跟随符号链接（isDirectory 对链接为假），名字不合 RUN_ID 的目录项不当作运行
  try { ids = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && RUN_ID.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
  const out: RunEntry[] = [];
  for (const id of ids) {
    const file = path.join(dir, id, 'run.json');
    if (!fs.existsSync(file)) {
      // 没有 run.json 但轨迹文件都在：被硬杀的运行，重建出来（状态 running），不算"读不出来"
      const recovered = recoverRun(root, id);
      if (recovered != null) { out.push({ runId: id, at: recovered.run.createdAt, run: recovered.run, problem: null }); continue; }
      out.push({ runId: id, at: '', run: null, problem: '没有 run.json（目录残留或写入中断）' }); continue;
    }
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf8') as string) as RunRecord;
      if (!Array.isArray(run.trials)) throw new Error('没有 trials');
      const mismatch = idMismatch('run.json', run.runId, id);
      if (mismatch != null) throw new Error(mismatch);
      out.push({ runId: id, at: run.createdAt ?? '', run, problem: null });
    } catch (e) {
      out.push({ runId: id, at: '', run: null, problem: e instanceof Error ? e.message : String(e) });
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

const pct = (x: number | null): string => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);

/** 历史表：时间(UTC)、模型、agent、用例数、通过率、请求数、费用、状态。unknown 就是 unknown（—），不写 0。
 *  状态列如实写 completed / interrupted / aborted / running；没跑完的运行一眼看得出。 */
export function renderHistory(root: string, opts: { model?: string; agent?: string; limit?: number } = {}): { text: string[]; total: number; bad: number } {
  const all = listRuns(root).filter((e) => {
    if (opts.model != null && !(e.run?.models ?? []).includes(opts.model)) return false;
    if (opts.agent != null && !(e.run?.agents ?? []).includes(opts.agent)) return false;
    return true;
  });
  const limit = opts.limit ?? 20;
  const rows = all.slice(0, limit);
  const lines: string[] = [];
  if (all.length > rows.length) lines.push(`（共 ${all.length} 次运行，只列最近 ${rows.length} 次——加 --limit 调）`);
  // 运行 id 里的时间是本地时间，createdAt 是 ISO UTC：时间列必须标明时区，否则同一行里两个时间差着时区，读起来像"对不上"
  lines.push(`${'运行'.padEnd(44)}${'时间(UTC)'.padEnd(21)}${'模型'.padEnd(14)}${'agent 数'.padEnd(9)}${'轮次'.padEnd(7)}${'通过率'.padEnd(7)}${'请求'.padEnd(7)}${'费用'.padEnd(12)}状态`);
  for (const e of rows) {
    if (e.run == null) { lines.push(`${e.runId.padEnd(44)}${'—'.padEnd(21)}读不出来：${e.problem ?? ''}`); continue; }
    const r = e.run;
    const judged = r.trials.filter((t) => t.status !== 'indeterminate');
    const pass1 = judged.length > 0 ? judged.filter((t) => t.status === 'pass').length / judged.length : null;
    const cost = r.costs?.totalUsd;
    lines.push([
      r.runId.padEnd(44), (r.createdAt ?? '').replace('T', ' ').slice(0, 19).padEnd(21),
      (r.models ?? []).join('+').slice(0, 12).padEnd(14), String((r.agents ?? []).length).padEnd(9),
      String(r.trials.length).padEnd(7), pct(pass1).padStart(6).padEnd(7),
      (r.requests != null ? String(r.requests) : '—').padEnd(7),
      (cost != null ? `$${usdText(cost)}` : r.costs != null ? '有未知' : '—').padEnd(12),
      runStatusLabel(r),
    ].join(''));
  }
  return { text: lines, total: rows.length, bad: rows.filter((e) => e.run == null).length };
}

/** inspect：一次运行的实验清单（manifest）+ 关键数字。查不到 → 抛错，由 CLI 退 2。
 *  没有收尾的运行（进程被硬杀）也看得了：清单换成"开跑时的设置"（start.json），并写明没有收尾。 */
export function renderInspect(root: string, runId: string): { text: string[]; fields: number } {
  const dir = runDirOrThrow(root, runId); // 与其它读命令同一道边界闸：格式、父目录、拒绝符号链接
  const runFile = path.join(dir, 'run.json');
  let run: RunRecord;
  let recovered = false;
  if (!fs.existsSync(runFile)) {
    const start = readStart(dir);
    if (start != null) { const mismatch = idMismatch('start.json', start.runId, runId); if (mismatch != null) throw new Error(mismatch); }
    const rec = recoverRun(root, runId);
    if (rec == null) throw new Error(`没有这次运行的结果：results/${runId}/run.json`);
    run = rec.run; recovered = true;
  } else {
    run = JSON.parse(fs.readFileSync(runFile, 'utf8') as string) as RunRecord;
    if (!Array.isArray(run.trials)) throw new Error(`results/${runId}/run.json 不是一次运行的结果（没有 trials）`);
    const mismatch = idMismatch('run.json', run.runId, runId);
    if (mismatch != null) throw new Error(mismatch);
  }
  const lines: string[] = [`run ${run.runId}（${run.createdAt}）· 状态 ${runStatusLabel(run)}`];
  if (run.halt != null) lines.push(`  没跑完：${run.halt.message}`);
  let manifest: Record<string, unknown> | null = null;
  const manifestFile = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifestFile)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8') as string) as Record<string, unknown>; } catch { lines.push('manifest.json 读不出来（损坏）'); }
    // 目录里的 ID、run.json 的 ID、manifest 的 ID 三者要一致：不一致就点名（目录被改过名，或文件来自别的运行）
    if (manifest != null) { const mismatch = idMismatch('manifest.json', manifest.runId, runId); if (mismatch != null) { lines.push(`⚠ ${mismatch}`); manifest = null; } }
  } else if (recovered) lines.push('（没有收尾，所以没有 manifest.json——下面是开跑时记下的设置，见 start.json）');
  else lines.push('（没有 manifest.json——V1.4 之前的旧结果）');
  if (manifest == null && recovered) {
    const start = readStart(dir);
    if (start != null) manifest = { ...start, note: '来自 start.json（开跑时的设置），不是收尾的实验清单' } as Record<string, unknown>;
  }
  if (manifest != null) {
    const kv: Array<[string, unknown]> = Object.entries(manifest);
    for (const [k, v] of kv) lines.push(`  ${k}: ${typeof v === 'object' && v != null ? JSON.stringify(v) : String(v)}`);
    lines.push(`（实验清单共 ${kv.length} 项；跑这局用的什么配置、什么版本，都在上面）`);
  }
  // 源码版本（V1.8-14）：这次结果是哪一份程序跑出来的——Git 位置 + 摘要，说人话；再与当前工作树的摘要对照（此后程序 / 用例改没改过）
  const src: unknown = run.source ?? manifest?.source;
  if (isRec(src) && typeof src.digest === 'string') {
    const where = typeof src.commit === 'string'
      ? `commit ${src.commit.slice(0, 12)}（分支 ${src.branch ?? '游离 HEAD'}；${src.dirty === true ? '跑的时候工作区有没提交的改动——结果不完全对应这个提交，以摘要为准' : src.dirty === false ? '工作区干净' : '工作区脏不脏未知'}）`
      : '没有 Git 仓库（或一次提交都没有）——commit / 分支 / 脏状态未知，不编造；"哪一份程序"只能按摘要对';
    const now = sourceRevision(root);
    lines.push(`源码版本：${where} · 源码摘要 ${src.digest}`);
    lines.push(now.digest === src.digest
      ? `  当前工作树的摘要与它一致——现在盘上的程序、档案、用例、价格表与跑的时候是同一份`
      : `  ⚠ 当前工作树的摘要是 ${now.digest}，与这次运行不一样——此后程序 / 档案 / 用例 / 价格表改过；要复核这次结果，得回到${typeof src.commit === 'string' ? ` commit ${src.commit.slice(0, 12)}` : '摘要'}对应的那一份`);
  } else lines.push('源码版本：这次结果没有记录（V1.8 之前的运行）——哪一份程序跑出来的无从查起');
  // 循环协议是测评台假设的 agent（V1.8-12）：结果不是在核实过的循环行为下跑出来的——单独点出来，不埋在清单里
  const assumed: unknown = run.agentProtocolAssumptions ?? manifest?.protocolAssumptionsByAgent;
  if (isRec(assumed)) {
    const rows = Object.entries(assumed).filter(([, fields]) => isRec(fields) && Object.keys(fields).length > 0).map(([id, fields]) => `${id}（${Object.keys(fields as Rec).join('、')}）`);
    if (rows.length > 0) lines.push(`⚠ 循环协议是测评台假设（没在真实客户端里核实过）：${rows.join('、')}——这些 agent 的结论要打折`);
  }
  // 接口自报的模型与指纹（V1.19）：登记里的模型名底下实际是哪个模型；一次运行里不止一个就点出来
  lines.push(...servedLines(run).map((l) => `  ${l}`));
  const judged = run.trials.filter((t) => t.status !== 'indeterminate');
  const pass = judged.filter((t) => t.status === 'pass').length;
  const abnormal = run.trials.flatMap((t) => t.abnormalFinish ?? []);
  lines.push(`轮次 ${run.trials.length}（判定 ${judged.length}、通过 ${pass}、未定 ${run.trials.length - judged.length}）`
    + `；请求 ${run.requests != null ? String(run.requests) : '未知'}（${runBudgetNote(run) ?? '未设预算'}）`
    + (abnormal.length > 0 ? `；非正常收尾 ${abnormal.length} 个轮次（${[...new Set(abnormal)].join('、')}）` : '')
    + ((run.segments?.length ?? 0) > 1 ? `；分 ${run.segments?.length ?? 0} 段跑完（续跑）` : ''));
  const unreported = run.costs?.usageUnknown ?? [];
  const unknownNote = unknownAttemptsNote(run);
  if (run.costs != null) {
    lines.push(`费用（${run.costs.basis === 'usage' ? `按实际用量折算——${usageBaseNote(run)}` : ''}，${priceNoteOf(run)}，非账单）：`
      + Object.entries(run.costs.models).map(([id, usd]) => `${id} ${usd == null ? '未知' : `$${usdText(usd)}`}`).join(' · ')
      + (run.costs.totalUsd != null ? `；已知合计 $${usdText(run.costs.totalUsd)}` : '；全部未知')
      + (unreported.length > 0 ? `；有轮次的尝试一笔用量都没报：${unreported.join('、')}` : '') + (unknownNote !== '' ? `；${unknownNote}` : ''));
  } else lines.push(unknownNote !== '' ? `费用：—（无价格表或纯 oracle）；${unknownNote}` : '费用：—（无价格表或纯 oracle）');
  const failed = run.trials.filter((t) => t.status === 'fail');
  if (failed.length > 0) lines.push(`失败轮次 ${failed.length} 条：${[...new Set(failed.map((t) => t.caseId))].slice(0, 10).join('、')}${new Set(failed.map((t) => t.caseId)).size > 10 ? '…' : ''}`);
  return { text: lines, fields: manifest != null ? Object.keys(manifest).length : 0 };
}
