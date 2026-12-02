// JSON file store for audits. Single file data/audits.json, no DB server.
// Upsert by address (lowercase), keep newest first, cap at 500 entries.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Audit, Eip7702Alert } from './types.js';
import type { AgentDecision } from './agents/types.js';
import type { WatchlistFinding } from './watchlist.js';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const FILE = path.join(DATA_DIR, 'audits.json');
const MAX_ENTRIES = 500;

export async function loadAudits(): Promise<Audit[]> {
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Audit[]) : [];
  } catch {
    return [];
  }
}

// Writes are serialized through a promise chain: concurrent saves used
// to read-modify-write the same file and silently drop all but one.
let auditWriteQueue: Promise<void> = Promise.resolve();

export async function saveAudit(audit: Audit): Promise<Audit> {
  const task = auditWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const all = await loadAudits();
    const key = audit.address.toLowerCase();
    const idx = all.findIndex((a) => a.address.toLowerCase() === key);
    audit.updatedAt = new Date().toISOString();
    if (idx >= 0) all[idx] = audit;
    else all.unshift(audit);
    const trimmed = all.slice(0, MAX_ENTRIES);
    await fs.writeFile(FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  });
  auditWriteQueue = task.catch(() => {});
  await task;
  return audit;
}

export async function getAudit(address: string): Promise<Audit | null> {
  const all = await loadAudits();
  const key = address.toLowerCase();
  return all.find((a) => a.address.toLowerCase() === key) ?? null;
}

export async function listAudits(limit = 50): Promise<Audit[]> {
  const all = await loadAudits();
  return all.slice(0, limit);
}

const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
const MAX_ALERTS = 200;

export async function loadEip7702Alerts(): Promise<Eip7702Alert[]> {
  try {
    const raw = await fs.readFile(ALERTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // facts.chainId is stored as a plain number (JSON has no bigint);
    // revive it so loaded alerts keep the typed contract (bigint).
    return parsed.map((a: any) => {
      if (a?.facts && typeof a.facts.chainId === 'number') {
        return { ...a, facts: { ...a.facts, chainId: BigInt(a.facts.chainId) } };
      }
      return a as Eip7702Alert;
    });
  } catch {
    return [];
  }
}

let alertWriteQueue: Promise<void> = Promise.resolve();

export async function saveEip7702Alert(alert: Eip7702Alert): Promise<Eip7702Alert> {
  const task = alertWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const all = await loadEip7702Alerts();
    const idx = all.findIndex((a) => a.id === alert.id);
    if (idx >= 0) all[idx] = alert;
    else all.unshift(alert);
    const trimmed = all.slice(0, MAX_ALERTS);
    await fs.writeFile(
      ALERTS_FILE,
      JSON.stringify(trimmed, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 2),
      'utf8',
    );
  });
  alertWriteQueue = task.catch(() => {});
  await task;
  return alert;
}

export async function listEip7702Alerts(limit = 50): Promise<Eip7702Alert[]> {
  const all = await loadEip7702Alerts();
  return all.slice(0, limit);
}

// Agent decisions store. One file data/agent-decisions.json, newest
// first, capped at 200 entries. Writes are serialized through a
// promise chain, the same pattern as saveEip7702Alert. A stored
// decision always carries agentAddress, the agent that made it.
const AGENT_DECISIONS_FILE = path.join(DATA_DIR, 'agent-decisions.json');
const MAX_AGENT_DECISIONS = 200;

export async function loadAgentDecisions(): Promise<AgentDecision[]> {
  try {
    const raw = await fs.readFile(AGENT_DECISIONS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AgentDecision[]) : [];
  } catch {
    return [];
  }
}

let agentDecisionWriteQueue: Promise<void> = Promise.resolve();

export async function saveAgentDecision(
  decision: AgentDecision,
): Promise<AgentDecision> {
  if (!decision.agentAddress) {
    throw new Error('saveAgentDecision requires decision.agentAddress');
  }
  const task = agentDecisionWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const all = await loadAgentDecisions();
    all.unshift(decision);
    const trimmed = all.slice(0, MAX_AGENT_DECISIONS);
    await fs.writeFile(AGENT_DECISIONS_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  });
  agentDecisionWriteQueue = task.catch(() => {});
  await task;
  return decision;
}

export async function listAgentDecisions(limit = 50): Promise<AgentDecision[]> {
  const all = await loadAgentDecisions();
  return all.slice(0, limit);
}

// Locked-wallet watchlist state. One file data/watchlist.json holding
// the locked wallets, their live risky-approval findings, and when the
// history scan last ran. Same serialized-write pattern as the alerts.
const WATCHLIST_FILE = path.join(DATA_DIR, 'watchlist.json');
const MAX_WATCHLIST_FINDINGS = 200;

export interface WatchlistState {
  wallets: string[];
  findings: WatchlistFinding[];
  updatedAt: string | null;
}

export async function loadWatchlist(): Promise<WatchlistState> {
  try {
    const raw = await fs.readFile(WATCHLIST_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.findings)) {
      return {
        wallets: Array.isArray(parsed.wallets) ? parsed.wallets : [],
        findings: parsed.findings as WatchlistFinding[],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    }
    return { wallets: [], findings: [], updatedAt: null };
  } catch {
    return { wallets: [], findings: [], updatedAt: null };
  }
}

let watchlistWriteQueue: Promise<void> = Promise.resolve();

export async function saveWatchlist(state: WatchlistState): Promise<WatchlistState> {
  const task = watchlistWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const trimmed = {
      wallets: state.wallets,
      findings: state.findings.slice(0, MAX_WATCHLIST_FINDINGS),
      updatedAt: state.updatedAt,
    };
    await fs.writeFile(WATCHLIST_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  });
  watchlistWriteQueue = task.catch(() => {});
  await task;
  return state;
}
