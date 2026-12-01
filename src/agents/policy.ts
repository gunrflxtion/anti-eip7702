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

// The allowlist lives in eip7702Alert.ts: one list for the watcher and
// the policy, so they can never disagree about what is allowlisted.
// Safe and Coinbase Smart Wallet are NOT in it, for the reasons noted
// there. The names are re-exported here so existing importers
// (registry, tests) keep working.
export {
  BASE_EIP7702_PROXY,
  METAMASK_DELEGATOR,
  CALIBUR_V1_1,
  CALIBUR_V1_0,
  KERNEL_V3_3,
  KNOWN_GOOD_DELEGATES,
  isKnownGoodDelegate,
} from '../eip7702Alert.js';

function sameAddress(a: string, b: string): boolean {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return a.toLowerCase() === b.toLowerCase();
  }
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
