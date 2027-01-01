// 变异 / 探针台账的归因报告（V1.25-01 / -03）：跑一遍 validate，拿 --json 里同一份台账（stats.mutations.rows / stats.probes.rows），
// 对归因文件（docs/v125-ledger.json）做核对，或把完整台账写成 markdown。不发请求、不改任何文件（--write 指定的输出除外）。
// 用法：node scripts/ledger-report.mjs --check              每条漏判恰好归一类、规则不过期、负责的用例真抓得到、已修的缺陷现在是抓到的——有问题退出 1
//       node scripts/ledger-report.mjs --write docs/v125-ledger.md   每条漏判行 + 归类 + 负责的用例，写成 markdown
//       node scripts/ledger-report.mjs --stats            只打印汇总
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateAll } from '../src/validate.ts';
import { ATTRIBUTION_FILE, attribute, checkAttribution, loadAttribution } from '../src/attribution.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [, , mode = '--stats', target] = process.argv;
if (!['--check', '--write', '--stats'].includes(mode)) throw new Error('用法：node scripts/ledger-report.mjs --check | --write <输出.md> | --stats');
if (mode === '--write' && (target == null || !target.endsWith('.md'))) throw new Error('--write 要给一个 .md 输出路径');

const file = loadAttribution(ROOT);
const report = await validateAll(ROOT);
const check = checkAttribution(file, report.stats);

if (mode === '--check' || mode === '--stats') {
  for (const line of check.summary) console.log(line);
  for (const p of check.problems) console.log(`✗ ${p}`);
  if (check.problems.length === 0) console.log('✓ 归因文件与台账对得上');
  process.exitCode = check.ok ? 0 : 1;
}

if (mode === '--write') {
  const result = attribute(file, report.stats);
  const m = report.stats.mutations;
  const p = report.stats.probes;
  const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
  const cell = (s) => clip(String(s ?? ''), 160).replaceAll('|', '\\|').replaceAll('\n', ' ');
  const out = [];
  out.push(`# 变异 / 探针台账归因（程序版本 ${file.programVersion}）`);
  out.push('');
  out.push(`> 由 \`node scripts/ledger-report.mjs --write ${path.basename(target)}\` 生成，别手改——要改归类改 \`docs/v125-ledger.json\` 的规则再重新生成。`);
  out.push(`> ${file.scope}`);
  out.push('');
  out.push(`## 口径与分母`);
  out.push('');
  out.push(`- 自动变异（src/mutations.ts，15 种）：适用 ${m.applicable} · 有效 ${m.effective} · 抓到 ${m.caught} · 漏掉 ${m.missed}（高风险 ${m.highRiskMissed}，其中无人负责 ${m.highRiskUnexplained}）· 执行结果没变 ${m.ineffective}`);
  out.push(`- 探针（src/probes.ts，4 种）：适用 ${p.applicable} · 有效 ${p.effective} · 抓到 ${p.caught} · 漏掉 ${p.missed}（其中无人负责 ${p.unexplained}）· 执行结果没变 ${p.ineffective}`);
  out.push(`- 漏判的归类分布：${Object.entries(result.byCategory).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  out.push('');
  out.push(`## 归类`);
  out.push('');
  for (const [k, v] of Object.entries(file.categories)) out.push(`- **${k}**：${v}`);
  out.push('');
  out.push(`## 已修的确认缺陷`);
  out.push('');
  out.push(`| 用例 | 变异 | 修之前 | 怎么修的 | 现在 |`);
  out.push(`| --- | --- | --- | --- | --- |`);
  for (const f of file.fixed) {
    const hit = m.rows.find((r) => r.case === f.case && r.mutation === f.mutation);
    out.push(`| ${f.case} | ${f.mutation} | ${cell(f.was)} | ${cell(f.how)} | ${hit?.id ?? '—'} ${hit?.status ?? '没有这一行'} |`);
  }
  out.push('');
  out.push(`## 逐条漏判`);
  out.push('');
  for (const rule of file.rules) {
    const mine = result.rows.filter((r) => r.rule.id === rule.id);
    out.push(`### ${rule.id} ${rule.mutation} · ${rule.category} · ${mine.length} 行`);
    out.push('');
    out.push(rule.reason);
    if (rule.evidence != null) out.push(`\n证据：${rule.evidence}`);
    if (rule.responsible?.length) out.push(`\n负责的用例（已核实对同种${rule.target === 'probe' ? '探针' : '变异'}抓得到）：${rule.responsible.map((x) => `\`${x.case}\` × ${x.mutation}`).join('、')}`);
    if (rule.ticket != null) out.push(`\n转去的回归任务：**${rule.ticket}**`);
    out.push('');
    out.push(`| 台账 | agent | 用例 | 风险 | covers | 作者说明 | 参考轨迹被改在哪 |`);
    out.push(`| --- | --- | --- | --- | --- | --- | --- |`);
    for (const { row } of mine) {
      out.push(`| ${row.id} | ${row.agent} | \`${row.case}\` | ${row.risk} | ${row.covered === true ? '是' : '—'} | ${cell(row.note ?? '—')} | ${cell(row.change.join('；'), 120)} |`);
    }
    out.push('');
  }
  fs.writeFileSync(path.resolve(ROOT, target), `${out.join('\n')}\n`, 'utf8');
  for (const line of check.summary) console.log(line);
  for (const q of check.problems) console.log(`✗ ${q}`);
  console.log(`已写 ${target}（${result.rows.length} 行）`);
  process.exitCode = check.ok ? 0 : 1;
}
