// Shared contracts for the ANTI EIP-7702 engine.
import type { AlertFacts } from './agents/types.js';
// Every lane MUST import these types and match these shapes exactly.
// Do not change this file without coordinator approval.

export type Verdict = 'SAFE' | 'RISKY' | 'HONEYPOT' | 'UNKNOWN';
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'unknown';

export interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** Risk points this check contributes when it fails/warns (0 if pass). */
  weight: number;
}

export interface SimResult {
  buyOk: boolean;
  sellOk: boolean;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  sellReverted: boolean;
  buyAmountOut: string | null;
  sellAmountOut: string | null;
  error?: string;
}

export interface GoPlusResult {
  isHoneypot: boolean | null;
  buyTax: number | null;
  sellTax: number | null;
  cannotBuy: boolean | null;
  cannotSellAll: boolean | null;
  ownerAddress: string | null;
  holderCount: number | null;
  /** Share of total supply held by the owner, in percent (0-100). */
  ownerPercent: number | null;
  raw: unknown;
}

export interface AnalysisResult {
  address: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  owner: string | null;
  isProxy: boolean;
  canMint: boolean;
  canPause: boolean;
  canBlacklist: boolean;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  maxTxPct: number | null;
  checks: CheckResult[];
  goplus: GoPlusResult | null;
}

export interface NewTokenEvent {
  tokenAddress: string;
  pairAddress: string;
  pairType: 'V2' | 'V3';
  liquidityUsd: number | null;
  blockNumber: bigint;
  txHash: string;
}

export interface Audit {
  address: string;
  chainId: number;
  poolAddress: string | null;
  pairType: 'V2' | 'V3' | 'manual' | null;
  liquidityUsd: number | null;
  name: string | null;
  symbol: string | null;
  score: number; // 0-100, higher = riskier
  verdict: Verdict;
  checks: CheckResult[];
  simulation: SimResult | null;
  goplus: GoPlusResult | null;
  createdAt: string;
  updatedAt: string;
  source: 'listener' | 'on-demand';
  /** True only for clearly labeled demo samples, never for live audits. */
  sample?: boolean;
}

export type AlertLevel = 'low' | 'medium' | 'high' | 'critical';

export interface Eip7702Alert {
  /** Unique key: `tx:<txHash>:<eoa>` for a single delegation,
   *  `mass:<delegate>:<windowStartBlock>` for mass-delegation,
   *  `manual:<eoa>` for an on-demand delegated-EOA check,
   *  `massauth:<txHash>:<eoa>` for mass-authorization (P5),
   *  `batchphish:<txHash>:<eoa>` for batch phishing (P2),
   *  `executor:<delegate>:<eoa>` for unguarded-executor exposure (P4),
   *  `approval:<chain>:<txHash|history>:<wallet>:<token>:<spender>`
   *  for a risky approval on a locked wallet,
   *  `risky-transfer:<chain>:<txHash>:<wallet>` for tokens leaving a
   *  locked wallet to a known drainer/sweeper,
   *  `tx-alert:<chain>:<txHash>:<wallet>:<direction>:<token>` for a
   *  token transfer in/out of a locked wallet,
   *  `nft-transfer:<chain>:<txHash>:<wallet>:<token>:<tokenId>` for
   *  an NFT in/out, `swap:<chain>:<txHash>:<wallet>` for an inferred
   *  swap, `token-risk:<token>` for a flagged token,
   *  `delegation:<chain>:<wallet>:<delegate>` for a locked wallet
   *  that is EIP-7702 delegated. The chain is part of the id: the
   *  same tx hash can exist on two chains. */
  id: string;
  /** Chain slug, for example "base". Absent for the old mainnet-only
   *  delegation alerts, which never carried one. */
  chain?: string;
  chainId?: number;
  level: AlertLevel;
  kind:
    | 'delegation'
    | 'mass-delegation'
    | 'delegated-eoa'
    | 'batch-phishing'
    | 'mass-authorization'
    | 'executor-exposure'
    | 'risky-approval'
    | 'risky-transfer'
    | 'tx-alert'
    | 'nft-transfer'
    | 'swap'
    | 'token-risk';
  /** Short human detail for the notify title, for example
   *  "transfer in · 120 USDC" or "NFT #123 in · Collection X".
   *  When absent, the notifier builds the title from kind + level. */
  detail?: string;
  /** The delegating EOA (null for mass-delegation aggregates). */
  eoa: string | null;
  /** The contract the EOA delegated to. */
  delegate: string;
  reason: string;
  txHash: string | null;
  blockNumber: number | null;
  createdAt: string;
  /** Optional facts for the agents-mode policy engine. Absent for
   *  alerts from paths that do not carry one authorization (for
   *  example drain alerts from logs). */
  facts?: AlertFacts;
}

/** Raw hot-path event: what the watcher emits before enrichment.
//  The hot path only emits, saves, and sends the basic notify; the
//  async worker enriches swap/token-risk events and only then sends
//  a follow-up when the verdict changes or a route is attached. */
export interface WatchEvent {
  kind: 'tx-alert' | 'nft-transfer' | 'swap' | 'token-risk' | 'risky-approval' | 'risky-transfer' | 'delegation';
  level: AlertLevel;
  /** Chain slug, for example "base". */
  chain?: string;
  /** The locked wallet this event is about. */
  eoa: string | null;
  token?: string;
  counterparty?: string;
  txHash: string | null;
  blockNumber: number | null;
  createdAt: string;
  detail: string;
}
