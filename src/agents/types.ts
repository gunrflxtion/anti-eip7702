// Types for agents mode: one agent is one policy profile that judges
// chain-wide EIP-7702 alerts. The deterministic engine decides; an
// optional explainer only frames the decision in words, never changes it.
// No signing, no on-chain transaction, read-only by design.

export type Decision = 'ALLOW' | 'WARN' | 'BLOCK';

export interface Policy {
  allowDelegates: string[];
  denyChainIdZero: boolean;
  denyUnverified: boolean;
  denyAllDelegation: boolean;
  defaultDecision: Decision;
  actionMap: Record<Decision, string>;
  maxDelegateAgeBlocks?: number;
}

export interface WalletAgent {
  address: string;
  owner: 'personal' | 'degen' | 'exchange';
  policy: Policy;
  memory: {
    delegations: { delegate: string; blockNumber: number | null }[];
    revoked: string[];
    keyCompromised: boolean;
  };
}

export interface AlertFacts {
  chainId: bigint;
  delegate: string;
  bytecodeSize: number;
  // 'verified' only when the delegate is on the known-good allowlist.
  // Anything else is 'unknown': the code never claims a delegate was
  // checked and failed, because without an Etherscan API key there is
  // no other honest source of verification.
  verification: 'verified' | 'unknown';
  delegateAgeBlocks: number | null;
}

export interface AgentDecision {
  address: string;
  agentAddress: string;
  decision: Decision;
  headline: string;
  ruleIds: string[];
  reasons: string[];
  action: string;
  confidence: number;
  source: 'engine' | 'llm' | 'fallback';
  createdAt: string;
}
