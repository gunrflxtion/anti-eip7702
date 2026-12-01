// Router for agents mode: fan-out of one chain alert to every
// registered agent. Each agent policy scores the same alert, so one
// event produces one decision per agent. That fan-out is the design
// (spec D2): one agent is one policy profile, and the feed is
// chain-wide. Decisions are stored and pushed over SSE.
// The router never signs and never moves funds on chain.
import { listAgents, recordDelegation } from './registry.js';
import { evaluatePolicy } from './policy.js';
import { explain } from './explainer.js';
import { saveAgentDecision } from '../store.js';
import { broadcastAgentDecision } from '../server.js';
import type { AgentDecision, AlertFacts } from './types.js';
import type { Eip7702Alert } from '../types.js';

export async function onAlert(alert: Eip7702Alert): Promise<AgentDecision[]> {
  const facts =
    (alert as Eip7702Alert & { facts?: AlertFacts }).facts ?? null;
  const decisions: AgentDecision[] = [];
  for (const agent of listAgents()) {
    try {
      let decision = evaluatePolicy(agent, alert);
      // The explainer always runs: with no EXPLAINER_API_URL it
      // returns the template fallback at once, so decisions carry
      // source 'fallback' instead of staying silent about framing.
      {
        const explained = await explain({
          alert,
          decision: decision.decision,
          ruleIds: decision.ruleIds,
          policy: agent.policy,
          memory: agent.memory,
          facts,
          agentAddress: agent.address,
        });
        // The LLM only rewords: headline, reasons and confidence.
        // Decision and action always stay exactly as the engine set them.
        decision = {
          ...decision,
          headline: explained.headline,
          reasons: explained.reasons,
          confidence: explained.confidence,
          source: explained.source,
        };
      }
      await saveAgentDecision(decision);
      broadcastAgentDecision(decision);
      // Record the delegation in memory only when the delegating EOA
      // is one of this agent's own wallets. Alerts are chain-wide:
      // recording every stranger's delegation under the agent's
      // address would fill its memory with delegations it never made.
      // recordDelegation ignores unknown addresses, so a stranger's
      // EOA is a no-op here.
      if (alert.kind === 'delegation' && alert.eoa) {
        recordDelegation(alert.eoa, alert.delegate);
      }
      decisions.push(decision);
    } catch (error) {
      console.error(`[agents] decision failed for ${agent.address}:`, error);
    }
  }
  return decisions;
}
