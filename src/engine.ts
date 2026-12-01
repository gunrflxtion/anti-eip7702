// Shared audit pipeline: one token address -> one Audit.
// Used by the live listener (src/index.ts). The on-demand HTTP endpoint
// (src/server.ts) runs the same steps inline; keep the two in sync.
import { getAddress, type PublicClient } from 'viem';
import { analyzeToken } from './analyzer.js';
import { simulateTrade } from './simulator.js';
import { scoreAudit } from './scorer.js';
import { saveAudit, getAudit } from './store.js';
import type { Audit } from './types.js';

export interface AuditInput {
  tokenAddress: string;
  pairAddress?: string | null;
  pairType?: 'V2' | 'V3' | 'manual' | null;
  liquidityUsd?: number | null;
}

const FRESH_MS = 3600_000; // re-audit at most once per hour per token

export async function runAudit(
  client: PublicClient,
  input: AuditInput,
  source: 'listener' | 'on-demand',
  opts?: { force?: boolean },
): Promise<Audit> {
  const address = getAddress(input.tokenAddress);
  if (!opts?.force) {
    const cached = await getAudit(address);
    if (cached && Date.now() - new Date(cached.updatedAt).getTime() < FRESH_MS) return cached;
  }
  const analysis = await analyzeToken(client, address);
  const simulation = await simulateTrade(client, address, { ethAmount: '0.01' });
  const { score, verdict, checks } = scoreAudit(analysis, simulation);
  const audit: Audit = {
    address,
    chainId: 1,
    poolAddress: input.pairAddress ?? null,
    pairType: input.pairType ?? 'manual',
    liquidityUsd: input.liquidityUsd ?? null,
    name: analysis.name,
    symbol: analysis.symbol,
    score,
    verdict,
    checks,
    simulation,
    goplus: analysis.goplus,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source,
  };
  await saveAudit(audit);
  return audit;
}
