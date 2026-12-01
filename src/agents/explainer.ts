// Optional LLM explainer for agent decisions.
//
// The LLM only frames a decision the deterministic engine already made.
// It never changes the decision or the action. When no explainer
// endpoint is configured, or the LLM reply fails validation, a plain
// template fallback is used instead, so the agent degrades to engine
// behaviour. This module only reads the alert and writes text: no
// signing and no on-chain action happens here.
import { SYSTEM } from './prompts.js';
import type {
  AgentDecision,
  AlertFacts,
  Decision,
  Policy,
  WalletAgent,
} from './types.js';
import type { Eip7702Alert } from '../types.js';

export interface ExplainInput {
  alert: Eip7702Alert;
  decision: Decision;
  ruleIds: string[];
  policy: Policy;
  memory: WalletAgent['memory'];
  facts?: AlertFacts | null;
  agentAddress: string;
}

const EXPLAINER_TIMEOUT_MS = 2000;

function fallbackExplanation(input: ExplainInput): AgentDecision {
  const address = input.alert.eoa ?? input.alert.delegate;
  return {
    address,
    agentAddress: input.agentAddress,
    decision: input.decision,
    headline: input.alert.reason,
    ruleIds: [...input.ruleIds],
    reasons: input.ruleIds.map((ruleId) => `rule ${ruleId} triggered this decision`),
    action: input.policy.actionMap[input.decision],
    confidence: 0.5,
    source: 'fallback',
    createdAt: new Date().toISOString(),
  };
}

interface LlmReply {
  address: string;
  decision: Decision;
  headline: string;
  ruleIds: string[];
  reasons: string[];
  action: string;
  confidence: number;
}

// The LLM reply is only trusted when it repeats the engine decision
// exactly: same decision, same action from the policy map, ruleIds that
// are a subset of the engine ruleIds, and the same address. A reply
// that asks for MOVE_FUNDS is only valid when the decision is BLOCK and
// the alert is critical or the agent memory says the key is compromised.
function isValidLlmReply(
  parsed: unknown,
  input: ExplainInput,
  address: string,
): parsed is LlmReply {
  if (!parsed || typeof parsed !== 'object') return false;
  const reply = parsed as Record<string, unknown>;
  if (reply.decision !== input.decision) return false;
  if (reply.action !== input.policy.actionMap[input.decision]) return false;
  if (!Array.isArray(reply.ruleIds)) return false;
  if (
    !reply.ruleIds.every(
      (id) => typeof id === 'string' && input.ruleIds.includes(id),
    )
  ) {
    return false;
  }
  if (reply.address !== address) return false;
  if (typeof reply.headline !== 'string') return false;
  if (!Array.isArray(reply.reasons)) return false;
  if (reply.action === 'MOVE_FUNDS') {
    const allowed =
      input.decision === 'BLOCK' &&
      (input.alert.level === 'critical' || input.memory.keyCompromised === true);
    if (!allowed) return false;
  }
  return true;
}

function stringifyInput(input: ExplainInput): string {
  return JSON.stringify(
    {
      alert: input.alert,
      decision: input.decision,
      ruleIds: input.ruleIds,
      policy: input.policy,
      memory: input.memory,
      facts: input.facts ?? null,
    },
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
  );
}

export async function explain(input: ExplainInput): Promise<AgentDecision> {
  const url = process.env.EXPLAINER_API_URL ?? '';
  if (!url) return fallbackExplanation(input);
  const address = input.alert.eoa ?? input.alert.delegate;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXPLAINER_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.EXPLAINER_API_KEY
          ? { Authorization: `Bearer ${process.env.EXPLAINER_API_KEY}` }
          : {}),
      },
      body: JSON.stringify({
        model: process.env.EXPLAINER_MODEL ?? 'gpt-4o-mini',
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: stringifyInput(input) },
        ],
        temperature: 0,
        max_tokens: 250,
      }),
      signal: controller.signal,
    });
    if (!response.ok) return fallbackExplanation(input);
    const data = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return fallbackExplanation(input);
    const parsed: unknown = JSON.parse(content);
    if (!isValidLlmReply(parsed, input, address)) {
      return fallbackExplanation(input);
    }
    return {
      address,
      agentAddress: input.agentAddress,
      decision: input.decision,
      headline: parsed.headline,
      ruleIds: [...parsed.ruleIds],
      reasons: parsed.reasons
        .filter((reason): reason is string => typeof reason === 'string')
        .slice(0, 3),
      action: parsed.action,
      confidence:
        typeof parsed.confidence === 'number' &&
        Number.isFinite(parsed.confidence)
          ? parsed.confidence
          : 0.5,
      source: 'llm',
      createdAt: new Date().toISOString(),
    };
  } catch {
    return fallbackExplanation(input);
  } finally {
    clearTimeout(timer);
  }
}
