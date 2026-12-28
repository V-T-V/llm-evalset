// src/judge.ts — 判定：把一条用例的判据全部跑完再下结论（不止于第一条失败，报告逐条列出）。
// 结论三态：通过 / 失败（断言失败·判据出错·未完成）/ 未定（没测成——缺凭证、接口故障、超时、预算闸）。
// 未定永不计入通过率。优先级：判据出错 > 断言失败 > 未完成 > 通过。
// "未完成"只在没有任何判据报不通过时才单独成类——有判据真失败了，就叫断言失败（变异自测靠这个区分
// "断言真抓到了"与"只是没跑完"）。
import { runCheck } from './checks.ts';
import { metricsOf } from './loop.ts';
import type { CaseDef, CheckResult, JudgeResult, Observation } from './types.ts';

export function judge(caseDef: CaseDef, obs: Observation): JudgeResult {
  const metrics = metricsOf(obs);
  if (obs.error != null) return { status: 'indeterminate', failure: '', reason: obs.error, checks: [], metrics };
  const checks = caseDef.checks.map((ref, index) => runCheck(ref, obs, index));
  const unfinished = obs.status !== 'completed';
  if (unfinished) checks.push({ name: 'loop_completed', status: 'fail', detail: obs.statusDetail !== '' ? obs.statusDetail : obs.status });
  if (checks.some((c) => c.status === 'error')) return { status: 'fail', failure: '判据出错', reason: null, checks, metrics };
  if (checks.some((c) => c.name !== 'loop_completed' && c.status === 'fail')) {
    return { status: 'fail', failure: '断言失败', reason: null, checks, metrics };
  }
  if (unfinished) return { status: 'fail', failure: '未完成', reason: null, checks, metrics };
  return { status: 'pass', failure: '', reason: null, checks, metrics };
}

/** 没过的判据（通过的不列——报告只写哪里不对） */
export const failedOf = (result: JudgeResult): CheckResult[] => result.checks.filter((c) => c.status !== 'pass');
