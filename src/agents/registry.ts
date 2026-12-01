// In-memory registry of wallet agents. Keyed by lowercase address.
// Restart clears custom agents; only the 3 demo seeds below are built in.
// Seed addresses are demo addresses, not real user wallets.

import type { WalletAgent } from './types.js';
import { CALIBUR_V1_1, KERNEL_V3_3 } from './policy.js';

// Demo addresses (checksum-valid, one per agent, demo only).
export const SEED_AGENT_A_ADDRESS = '0x1111111111111111111111111111111111111111';
export const SEED_AGENT_B_ADDRESS = '0x2222222222222222222222222222222222222222';
export const SEED_AGENT_C_ADDRESS = '0x3333333333333333333333333333333333333333';

function seedAgents(): WalletAgent[] {
  return [
    {
      address: SEED_AGENT_A_ADDRESS,
      owner: 'personal',
      policy: {
        allowDelegates: [KERNEL_V3_3, CALIBUR_V1_1],
        denyChainIdZero: true,
        denyUnverified: false,
        denyAllDelegation: false,
        defaultDecision: 'WARN',
        actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
      },
      memory: { delegations: [], revoked: [], keyCompromised: false },
    },
    {
      address: SEED_AGENT_B_ADDRESS,
      owner: 'degen',
      policy: {
        allowDelegates: [],
        denyChainIdZero: true,
        denyUnverified: true,
        denyAllDelegation: false,
        defaultDecision: 'WARN',
        maxDelegateAgeBlocks: 100,
        actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
      },
      memory: { delegations: [], revoked: [], keyCompromised: false },
    },
    {
      address: SEED_AGENT_C_ADDRESS,
      owner: 'exchange',
      policy: {
        allowDelegates: [],
        denyChainIdZero: true,
        denyUnverified: false,
        denyAllDelegation: true,
        defaultDecision: 'BLOCK',
        actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'PAUSE_DEPOSITS' },
      },
      memory: { delegations: [], revoked: [], keyCompromised: false },
    },
  ];
}

const agents = new Map<string, WalletAgent>();

for (const agent of seedAgents()) {
  agents.set(agent.address.toLowerCase(), agent);
}

export function listAgents(): WalletAgent[] {
  return [...agents.values()];
}

export function getAgent(address: string): WalletAgent | undefined {
  return agents.get(address.toLowerCase());
}

export function upsertAgent(agent: WalletAgent): WalletAgent {
  agents.set(agent.address.toLowerCase(), agent);
  return agent;
}

export function recordDelegation(address: string, delegate: string): void {
  const agent = getAgent(address);
  if (!agent) return;
  const exists = agent.memory.delegations.some(
    (d) => d.delegate.toLowerCase() === delegate.toLowerCase(),
  );
  if (!exists) {
    agent.memory.delegations.push({ delegate, blockNumber: null });
  }
}

export function recordRevocation(address: string): void {
  const agent = getAgent(address);
  if (!agent) return;
  for (const d of agent.memory.delegations) {
    if (!agent.memory.revoked.some((r) => r.toLowerCase() === d.delegate.toLowerCase())) {
      agent.memory.revoked.push(d.delegate);
    }
  }
  agent.memory.delegations = [];
}
