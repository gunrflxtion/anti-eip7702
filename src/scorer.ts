import type { AnalysisResult, CheckResult, SimResult, Verdict } from './types.js';

/**
 * Scoring Rules:
 * - Start from analysis.checks. Add simulation-derived checks.
 * - Score = min(100, sum of weights of fail checks + round(half of weights of warn checks)).
 * - Unknown contributes 0.
 * - Hard overrides (score = 100, verdict = HONEYPOT):
 *   - sellReverted === true
 *   - sellTaxPct >= 90
 *   - GoPlus cannot_sell_all === true
 *   - GoPlus isHoneypot === true
 * - Thresholds:
 *   - score >= 70 => HONEYPOT
 *   - score >= 40 => RISKY
 *   - else => SAFE
 */

function deriveSimulationChecks(analysis: AnalysisResult, simulation: SimResult | null): CheckResult[] {
  if (!simulation) return [];

  const checks: CheckResult[] = [];

  // sim-buy: fail only on a real buy failure. "no liquidity pair found"
  // means there was no route to test (e.g. WETH itself), which is
  // unknown, not a failed buy — a failed buy would carry a revert error.
  const noRoute = simulation.error === 'no liquidity pair found';
  checks.push({
    id: 'sim-buy',
    label: 'Simulation: Buy',
    status: simulation.buyOk ? 'pass' : noRoute ? 'unknown' : 'fail',
    detail: simulation.buyOk
      ? 'Buy succeeded'
      : noRoute
        ? 'Buy not simulated: no liquidity pair found'
        : `Buy failed: ${simulation.error ?? 'reverted'}`,
    weight: 25,
  });

  // sim-sell: a sell revert is a hard fail; no route to test is unknown.
  checks.push({
    id: 'sim-sell',
    label: 'Simulation: Sell',
    status: simulation.sellReverted
      ? 'fail'
      : simulation.sellOk
        ? 'pass'
        : noRoute
          ? 'unknown'
          : 'fail',
    detail: simulation.sellReverted
      ? 'Sell reverted'
      : simulation.sellOk
        ? 'Sell succeeded'
        : noRoute
          ? 'Sell not simulated: no liquidity pair found'
          : `Sell failed: ${simulation.error ?? 'failed'}`,
    weight: 35,
  });

  // sim-sell-tax (fail if sellTaxPct >= 90, warn if >= 25)
  if (simulation.sellTaxPct !== null) {
    let status: CheckResult['status'] = 'pass';
    if (simulation.sellTaxPct >= 90) status = 'fail';
    else if (simulation.sellTaxPct >= 25) status = 'warn';
    checks.push({
      id: 'sim-sell-tax',
      label: 'Simulation: Sell Tax',
      status,
      detail: `Simulated sell tax: ${simulation.sellTaxPct}%`,
      weight: 20,
    });
  } else {
    checks.push({
      id: 'sim-sell-tax',
      label: 'Simulation: Sell Tax',
      status: 'unknown',
      detail: 'Sell tax not measured in simulation',
      weight: 20,
    });
  }

  return checks;
}

function calculateScore(checks: CheckResult[]): number {
  let score = 0;
  for (const check of checks) {
    if (check.status === 'fail') {
      score += check.weight;
    } else if (check.status === 'warn') {
      score += Math.round(check.weight / 2);
    }
  }
  return Math.min(100, score);
}

function checkHardOverrides(analysis: AnalysisResult, simulation: SimResult | null): boolean {
  if (simulation?.sellReverted === true) return true;
  const sellTaxPct = simulation?.sellTaxPct;
  if (sellTaxPct !== null && sellTaxPct !== undefined && sellTaxPct >= 90) return true;
  if (analysis.goplus?.cannotSellAll === true) return true;
  if (analysis.goplus?.isHoneypot === true) return true;
  return false;
}

function scoreToVerdict(score: number): Verdict {
  if (score >= 70) return 'HONEYPOT';
  if (score >= 40) return 'RISKY';
  return 'SAFE';
}

export function scoreFromChecks(checks: CheckResult[]): { score: number; verdict: Verdict } {
  const score = calculateScore(checks);
  return { score, verdict: scoreToVerdict(score) };
}

export function scoreAudit(
  analysis: AnalysisResult,
  simulation: SimResult | null
): { score: number; verdict: Verdict; checks: CheckResult[] } {
  const simChecks = deriveSimulationChecks(analysis, simulation);
  const allChecks = [...analysis.checks, ...simChecks];

  const hardOverride = checkHardOverrides(analysis, simulation);
  let score: number;
  let verdict: Verdict;

  if (hardOverride) {
    score = 100;
    verdict = 'HONEYPOT';
  } else {
    score = calculateScore(allChecks);
    verdict = scoreToVerdict(score);
  }

  // No signal at all is UNKNOWN, never SAFE: an address we could not
  // read (an EOA, or a token with no GoPlus data and no pool to test)
  // must not be reported as safe. The on-chain reads all failed, there
  // is no GoPlus record, and the simulation had no route to test.
  const noSignal =
    analysis.name === null &&
    analysis.symbol === null &&
    analysis.decimals === null &&
    analysis.owner === null &&
    analysis.goplus === null &&
    (simulation === null || simulation.error === 'no liquidity pair found');
  if (noSignal && verdict === 'SAFE') {
    verdict = 'UNKNOWN';
  }

  return { score, verdict, checks: allChecks };
}