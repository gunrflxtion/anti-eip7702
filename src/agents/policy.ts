// Policy engine for agents mode: deterministic evaluator, no LLM,
// no signing, no on-chain transaction. First matching rule wins.
// Rule order matters and is fixed by the spec.

import { getAddress } from 'viem';
import type { AgentDecision, Decision, WalletAgent } from './types.js';
import type { Eip7702Alert } from '../types.js';

// Reuse the denylist from the detector. Do not duplicate it here and
// never add guessed addresses.
export { KNOWN_SWEEPERS, isKnownSweeper } from '../eip7702Alert.js';
import { isKnownSweeper } from '../eip7702Alert.js';

// Known good EIP-7702 delegate targets. Every entry comes from the
// vendor's own public deployment list and was verified on-chain with
// eth_getCode on Ethereum mainnet (code returned, not 0x).
// Safe is NOT in this list: there is no canonical Safe singleton
// delegate address for EIP-7702 in any public source (the Safe path is
// a per-account ERC-7579 Safe account, not one delegate address).
// Coinbase Smart Wallet is NOT in this list either: its README forbids
// direct delegation to its implementation.
export const BASE_EIP7702_PROXY =
  '0x7702cb554e6bFb442cb743A7dF23154544a7176C'; // Base EIP7702Proxy, base/eip-7702-proxy v1.0.0; eth_getCode mainnet about 3.3 KB
export const METAMASK_DELEGATOR =
  '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'; // MetaMask EIP7702StatelessDeleGatorImpl, MetaMask/delegation-framework v1.3.0; eth_getCode mainnet about 11 KB
export const CALIBUR_V1_1 =
  '0x000000005c84F8Fd50b21CAC312528A64437030e'; // Uniswap Calibur v1.1.0, Uniswap/calibur README and Candide docs; eth_getCode mainnet about 22 KB
export const CALIBUR_V1_0 =
  '0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00'; // Uniswap Calibur v1.0.0, Uniswap/calibur README and ethereum.org Pectra guidelines; eth_getCode mainnet about 24.5 KB
export const KERNEL_V3_3 =
  '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28'; // ZeroDev Kernel v3.3 implementation, ZeroDev SDK KernelVersionToAddressesMap; eth_getCode mainnet about 24.5 KB

export const KNOWN_GOOD_DELEGATES: readonly string[] = [
  BASE_EIP7702_PROXY,
  METAMASK_DELEGATOR,
  CALIBUR_V1_1,
  CALIBUR_V1_0,
  KERNEL_V3_3,
] as const;

function sameAddress(a: string, b: string): boolean {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return a.toLowerCase() === b.toLowerCase();
  }
}

export function isKnownGoodDelegate(address: string): boolean {
  return KNOWN_GOOD_DELEGATES.some((d) => sameAddress(d, address));
}

function isSweeper(address: string): boolean {
  try {
    return isKnownSweeper(address);
  } catch {
    return false;
  }
}

// Bytecode size heuristic for rule 5: sweeper contracts are tiny
// forwarders with a hard-coded address. Source: DevX 7702-sweeper-check
// (contracts under about 1.2 KB with a hard-coded forward address).
// Threshold used here is 1100 bytes.
export const UNVERIFIED_SMALL_BYTECODE_MAX = 1100;

const CONFIDENCE: Record<string, number> = {
  'deny-all': 0.95,
  'chain-id-zero': 0.95,
  'known-sweeper': 0.95,
  allowlisted: 0.9,
  'unverified-small': 0.7,
  'old-unknown': 0.7,
  default: 0.5,
};

export function evaluatePolicy(agent: WalletAgent, alert: Eip7702Alert): AgentDecision {
  const policy = agent.policy;
  // alert.delegate is canonical; facts.delegate mirrors it when present.
  const delegate = alert.delegate;
  const facts = alert.facts;

  let decision: Decision;
  let ruleId: string;
  let headline: string;
  let reasons: string[];

  if (policy.denyAllDelegation && alert.kind === 'delegation') {
    decision = 'BLOCK';
    ruleId = 'deny-all';
    headline = 'This policy blocks every delegation.';
    reasons = ['deny-all: denyAllDelegation is on and this alert is a delegation.'];
  } else if (facts && facts.chainId === 0n && policy.denyChainIdZero) {
    decision = 'BLOCK';
    ruleId = 'chain-id-zero';
    headline = 'A chainId 0 authorization works on every chain, so this policy blocks it.';
    reasons = ['chain-id-zero: facts.chainId is 0 and denyChainIdZero is on.'];
  } else if (isSweeper(delegate)) {
    decision = 'BLOCK';
    ruleId = 'known-sweeper';
    headline = 'The delegate is on the known sweeper denylist.';
    reasons = [`known-sweeper: delegate ${delegate} is in KNOWN_SWEEPERS.`];
  } else if (policy.allowDelegates.some((d) => sameAddress(d, delegate))) {
    decision = 'ALLOW';
    ruleId = 'allowlisted';
    headline = "The delegate is on this agent's allowlist.";
    reasons = [`allowlisted: delegate ${delegate} is in policy.allowDelegates.`];
  } else if (
    facts &&
    policy.denyUnverified &&
    facts.verification !== 'verified' &&
    facts.bytecodeSize < UNVERIFIED_SMALL_BYTECODE_MAX
  ) {
    decision = 'WARN';
    ruleId = 'unverified-small';
    headline = 'The delegate has unknown verification status and its bytecode is small.';
    reasons = [
      `unverified-small: delegate ${delegate} has unknown verification status and bytecodeSize ${facts.bytecodeSize} is under ${UNVERIFIED_SMALL_BYTECODE_MAX} bytes.`,
    ];
  } else if (
    facts &&
    policy.maxDelegateAgeBlocks !== undefined &&
    facts.delegateAgeBlocks !== null &&
    facts.delegateAgeBlocks > policy.maxDelegateAgeBlocks &&
    facts.verification !== 'verified'
  ) {
    decision = 'BLOCK';
    ruleId = 'old-unknown';
    headline = 'The delegate is old but still unknown.';
    reasons = [
      `old-unknown: delegate ${delegate} is ${facts.delegateAgeBlocks} blocks old, over the ${policy.maxDelegateAgeBlocks} block limit, and still has unknown verification status.`,
    ];
  } else {
    decision = policy.defaultDecision;
    ruleId = 'default';
    headline = 'No rule matched, so the policy default decision applies.';
    reasons = facts
      ? [`default: no rule matched, using defaultDecision ${policy.defaultDecision}.`]
      : ['facts unavailable'];
  }

  return {
    address: alert.eoa ?? '',
    agentAddress: agent.address,
    decision,
    headline,
    ruleIds: [ruleId],
    reasons,
    action: policy.actionMap[decision],
    confidence: CONFIDENCE[ruleId] ?? 0.5,
    source: 'engine',
    createdAt: new Date().toISOString(),
  };
}
