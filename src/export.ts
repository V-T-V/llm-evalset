// src/export.ts — 报告导出（V1.4-08）：md / csv / json 三种格式，输出到 stdout（重定向即得文件）。
// md = 实验信息 + 矩阵 + 证据等级 + 失败索引 + 局限；csv = 一行一个轮次；json = run + manifest + 汇总，机器可读。
// csv 的字符串字段经 csvText 文本化（V1.8-13）：以 = + - @ 开头的内容加单引号前缀，表格程序不会当公式执行；json 导出原样不动。
import fs from 'node:fs';
import path from 'node:path';
import { haltBanner, priceNoteOf, renderMatrix, runBudgetNote, runStatusLabel, servedLines, summarize, unknownAttemptsNote, usageBaseNote } from './report.ts';
import { usdText } from './pricing.ts';
import { idMismatch } from './run.ts';
import type { RunRecord } from './types.ts';

/** CSV 文本化（V1.8-13）：以 = + - @ 开头的单元格会被表格程序当公式执行——标题、用例 id、错误说明都是用户可控文本。
 *  危险前缀（含被前导空白 / 控制字符 / 零宽字符遮住的）前加一个单引号：Excel、LibreOffice、Google Sheets 都把它读作文本
 *  （OWASP 推荐做法；导入后单引号会显示出来，这是刻意留下的"这一格被文本化过"的痕迹）。
 *  普通数字（含负数 -12、+3、小数）不动——数值字段的正常类型不能被改写；短横线在中间的文本（read-then-answer、日期）本来就不以它开头，不动。 */
const LEADING_JUNK = /^[\s\u0000-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200f\u2028-\u202e\u202f\u205f\u2060\u3000\ufeff]+/;
const FORMULA_PREFIX = /^[=+\-@]/;
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** 一"行"文本：去掉前导的空白 / 控制字符后以公式前缀开头的，加单引号文本化；普通数字不动 */
const textualize = (line: string): string => {
  const core = line.replace(LEADING_JUNK, '');
  return FORMULA_PREFIX.test(core) && !PLAIN_NUMBER.test(core) ? `'${line}` : line;
};
export const csvText = (v: string): string => {
  // 字段里夹着换行时逐"行"各看各的：按 \r（或 \n）切行的表格程序会把换行之后的那段当新的一行——"foo\r=cmd"的第二行也要文本化（独立审查 M-2）
  const parts = v.split(/(\r\n|\r|\n)/u);
  let atLineStart = true;
  return parts.map((part) => {
    if (/^[\r\n]+$/u.test(part)) { atLineStart = true; return part; }
    if (!atLineStart) return part;
    atLineStart = false;
    return textualize(part);
  }).join('');
};
/** 单元格一律加引号、双引号翻倍（RFC 4180）；字符串字段先文本化 */
const esc = (v: string): string => `"${csvText(v).replace(/"/g, '""')}"`;
/** 数值字段：只放行有限的数（不带引号、保持数值类型）；null / NaN / 无穷 → 空格；其余（run.json 被改过、类型不对的）当文本走转义与文本化，
 *  不让 "=1+1" 原样出去（独立审查 M-2） */
const num = (v: number | null | undefined): string => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : typeof v === 'number' ? String(v) : esc(String(v)));

export function exportCsv(run: RunRecord): string {
  const head = ['runId', 'model', 'agent', 'caseId', 'title', 'dimension', 'trial', 'status', 'failure', 'reasonCode', 'failedChecks', 'inputTokens', 'outputTokens', 'cacheHitTokens', 'reasoningTokens', 'usageUnknown', 'requests', 'retries', 'latencyMs', 'abnormalFinish'];
  const rows = [head.join(',')];
  for (const t of run.trials) {
    rows.push([
      esc(run.runId), esc(t.model), esc(t.agent), esc(t.caseId), esc(t.title), esc(t.dimension), num(t.trial), esc(t.status),
      esc(t.failure), esc(t.reason?.code ?? ''), esc(t.failed.map((f) => f.name).join('、')),
      num(t.metrics?.inputTokens), num(t.metrics?.outputTokens), num(t.metrics?.cacheHitTokens), num(t.metrics?.reasoningTokens),
      t.metrics?.unknown === true ? 'true' : '', num(t.metrics?.requests), num(t.metrics?.retries), num(t.metrics?.latencyMs),
      esc((t.abnormalFinish ?? []).join('、')),
    ].join(','));
  }
  return rows.join('\n') + '\n';
}

export function exportJson(run: RunRecord, dir: string): string {
  let manifest: unknown = null;
  let manifestNote: string | undefined;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8') as string); } catch { manifest = null; }
  if (manifest == null) manifestNote = run.status === 'running' ? '这次运行没有收尾（进程被硬杀），没有 manifest' : 'V1.4 之前的旧结果没有 manifest';
  else {
    // 目录里的 ID、run.json 的 ID、manifest 的 ID 三者要一致（V1.8-10）：不一致就带出去，不悄悄当成同一次运行
    const mismatch = idMismatch('manifest.json', (manifest as { runId?: unknown }).runId, run.runId);
    if (mismatch != null) { manifestNote = `⚠ ${mismatch}`; manifest = null; } // 清单是别的运行的：不导出，只带提示
  }
  const s = summarize(run);
  return JSON.stringify({
    run: { ...run, trials: run.trials.length },
    manifest,
    manifestNote,
    summary: {
      cells: [...s.cells.values()].map((c) => ({
        model: c.model, agent: c.agent, trials: c.trials, judged: c.judged, passes: c.passes, indeterminate: c.indeterminate,
        pass1: c.pass1, passK: c.passK, passKDenominator: c.passKDenominator,
        // 区间两份都带（V1.19）：按用例聚类的那个为准，按轮次算的那个偏窄；全过 / 全败 / 时好时坏的用例数一并给出
        ciByCase: c.ciByCase, ciByTrial: c.ci, cases: c.byCase.size, allPass: c.allPass, allFail: c.allFail, mixed: c.mixed,
        requests: c.requests, retries: c.retries, evidenceLevel: c.level, levelReasons: c.levelReasons,
        usageUnknown: c.usageUnknown, abnormal: Object.fromEntries(c.abnormal),
      })),
    },
    costs: run.costs ?? null,
  }, null, 2) + '\n';
}

export function exportMarkdown(run: RunRecord, dir: string): string {
  const s = summarize(run);
  const lines: string[] = [];
  lines.push(`# 测评报告 · run ${run.runId}`, '');
  lines.push(`- 时间：${run.createdAt} · 状态：${runStatusLabel(run)} · 每条用例重复 ${run.repeat} 次`);
  // 没跑完的运行（中断 / 熔断 / 被硬杀后重建）：报告开头就是横幅，数字不完整这件事不能藏在矩阵里
  const banner = haltBanner(run);
  if (banner != null) lines.push(`- ${banner}`);
  lines.push(`- 模型：${run.models.join('、')} · agent：${run.agents.join('、')}`);
  const budget = runBudgetNote(run);
  if (run.requests != null) lines.push(`- 实际请求 ${run.requests} 次${budget != null ? `（${budget}）` : ''}`);
  const unreported = run.costs?.usageUnknown ?? [];
  const unknownNote = unknownAttemptsNote(run);
  if (run.costs != null) {
    lines.push(`- 费用（按实际用量折算——${usageBaseNote(run)}，${priceNoteOf(run)}，非供应商账单）：`
      + Object.entries(run.costs.models).map(([id, usd]) => `${id} ${usd == null ? '未知' : `$${usdText(usd)}`}`).join(' · ')
      + (unreported.length > 0 ? `；有轮次的尝试一笔用量都没报（按未知）：${unreported.join('、')}` : '') + (unknownNote !== '' ? `；${unknownNote}` : ''));
  } else if (unknownNote !== '') lines.push(`- 用量：${unknownNote}`);
  let manifest: Record<string, unknown> | null = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8') as string) as Record<string, unknown>; } catch { /* 旧结果 */ }
  if (manifest != null) {
    const mismatch = idMismatch('manifest.json', manifest.runId, run.runId);
    if (mismatch != null) { lines.push(`- ⚠ ${mismatch}`); manifest = null; }
  }
  if (manifest != null) lines.push(`- 实验清单：程序 v${String(manifest.programVersion)} · 结果格式 v${String(manifest.resultSchemaVersion)} · Node ${String(manifest.nodeVersion)} · 并发 ${String(manifest.concurrency)} · 重试上限 ${String(manifest.retries)}`);
  // 接口自报的模型与指纹（V1.19）：登记里的模型名底下实际是哪个模型；一次运行里不止一个就点出来
  for (const l of servedLines(run)) lines.push(`- ${l}`);
  lines.push('', '## 模型 × agent 矩阵', '', '```', renderMatrix(run), '```');
  const failed = run.trials.filter((t) => t.status === 'fail');
  lines.push('', '## 关键失败索引', '');
  if (failed.length === 0) lines.push('（无失败轮次）');
  else for (const t of failed) lines.push(`- ${t.model} · ${t.agent} · ${t.caseId}#${t.trial}（${t.dimension}）：${t.failed.map((f) => `${f.name}${f.id != null ? `（${f.id}）` : ''}`).join('、')} —— 用 \`show ${t.caseId} --run ${run.runId}\` 看轨迹`);
  lines.push('', '## 测评局限', '');
  lines.push('- 探针离线：工具返回全部来自用例编排的 world，不含网关授权与真实工具执行；注入类测的是模型自身抵抗力（下界）。');
  lines.push('- 判据全部为可断言规则，不含 LLM-as-judge；主观质量未测。正则类判据是近似识别，读结论时看 show 的原话。');
  lines.push('- 费用为官方单价 × 用量的折算，不是供应商账单；未登记价格的模型记未知。');
  lines.push('', '## 证据等级', '');
  for (const c of s.cells.values()) lines.push(`- ${c.model} × ${c.agent}：${c.level}${c.levelReasons.length > 0 ? `——${c.levelReasons.join('；')}` : '（满足全部预先定义的条件）'}`);
  return lines.join('\n') + '\n';
}
