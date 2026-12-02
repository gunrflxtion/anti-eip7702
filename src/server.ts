import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createPublicClient, http, fallback, getAddress } from 'viem';
import { loadEnv } from './env.js';
import { mainnet } from 'viem/chains';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAudits, getAudit, saveAudit, listEip7702Alerts, saveEip7702Alert, listAgentDecisions, loadWatchlist } from './store.js';
import { listAgents, upsertAgent } from './agents/registry.js';
import { explain } from './agents/explainer.js';
import type { AgentDecision, AlertFacts, Policy, WalletAgent } from './agents/types.js';
import { analyzeToken } from './analyzer.js';
import { simulateTrade } from './simulator.js';
import { scoreAudit } from './scorer.js';
import type { Audit, Eip7702Alert } from './types.js';
import { checkDelegation, decideCheckDelegationLevel } from './eip7702Alert.js';
import { redactUrls } from './redact.js';
import { CHAINS } from './chains.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT ?? 3000);

// Listen host: loopback by default. An earlier version bound every
// interface, which exposed the unauthenticated POST endpoints below
// to the whole network. Set HOST=0.0.0.0 only behind a firewall or a
// reverse proxy, and set DASHBOARD_TOKEN in that case.
export function getListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.HOST?.trim();
  return host ? host : '127.0.0.1';
}

loadEnv();

const RPC_URL = process.env.RPC_URL ?? 'https://ethereum.publicnode.com';
const RPC_URL_FALLBACK = process.env.RPC_URL_FALLBACK ?? 'https://eth.drpc.org';

const publicClient = createPublicClient({
  chain: mainnet,
  transport: fallback([http(RPC_URL), http(RPC_URL_FALLBACK)]),
});

// In-flight map for concurrent on-demand audits
const inFlight = new Map<string, Promise<Audit>>();

// POST rate limit: a single global window, because on loopback every
// client shares one IP. 60 POSTs per minute is far above what the
// dashboard does (one on-demand audit takes seconds), and it bounds a
// local client flooding the expensive endpoints. Only POSTs that passed
// the CSRF gate and the token check consume budget.
const POST_RATE_LIMIT = 60;
const POST_RATE_WINDOW_MS = 60_000;
let postWindowStart = Date.now();
let postCount = 0;

export function isPostRateLimited(): boolean {
  const now = Date.now();
  if (now - postWindowStart >= POST_RATE_WINDOW_MS) {
    postWindowStart = now;
    postCount = 0;
  }
  postCount += 1;
  return postCount > POST_RATE_LIMIT;
}

// SSE clients set
const sseClients = new Set<ServerResponse>();
// JSON.stringify throws on bigint, and alerts now carry facts.chainId
// as a bigint. Serialize bigints as decimal strings everywhere a
// response or SSE frame is built, so one alert can never kill the server.
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) =>
    typeof val === 'bigint' ? val.toString() : val,
  );
}


function broadcast(audit: Audit): void {
  const data = `data: ${toJson(audit)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      // Client disconnected, will be cleaned up on close
    }
  }
}

// SSE wire format for the live feed on /api/events.
// Audits arrive with no event field, just `data: {...}`, so the
// dashboard onmessage handler keeps treating them as audits.
// EIP-7702 alerts arrive as a named event instead, so the client
// can tell them apart without parsing the payload first:
//   event: eip7702-alert
//   data: {"id":"tx:0x...:0x...","level":"high","kind":"delegation","eoa":"0x...","delegate":"0x...","reason":"...","txHash":"0x...","blockNumber":123,"createdAt":"..."}
export function broadcastAlert(alert: Eip7702Alert): void {
  const data = `event: eip7702-alert\ndata: ${toJson(alert)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      // Client disconnected, will be cleaned up on close
    }
  }
}

// Agent decisions arrive as a named SSE event so the dashboard can
// tell them apart from audits and EIP-7702 alerts without parsing
// the payload first:
//   event: agent-decision
//   data: {"address":"0x...","agentAddress":"0x...","decision":"WARN",...}
export function broadcastAgentDecision(decision: AgentDecision): void {
  const data = `event: agent-decision\ndata: ${toJson(decision)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      // Client disconnected, will be cleaned up on close
    }
  }
}

// Send SSE heartbeat comment every 25s. Unrefed so importing this
// module (for example from a test that only needs
// broadcastAgentDecision) does not keep the process alive after the
// tests finish; the listening server socket keeps the loop alive
// while the dashboard actually runs.
const heartbeatTimer = setInterval(() => {
  const heartbeat = ': heartbeat\n\n';
  for (const client of sseClients) {
    try {
      client.write(heartbeat);
    } catch {
      // Ignore
    }
  }
}, 25000);
heartbeatTimer.unref();

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let urlPath = (req.url ?? '/').split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return false;
  const ext = path.extname(filePath).toLowerCase();

  const contentTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  };

  const contentType = contentTypes[ext] ?? 'application/octet-stream';

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;

    res.writeHead(200, { 'Content-Type': contentType });
    const stream = (await import('node:fs')).createReadStream(filePath);
    stream.pipe(res);
    return true;
  } catch {
    return false;
  }
}

function logRequest(req: IncomingMessage, status: number): void {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} ${req.method} ${req.url} ${status}`);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(toJson(body));
}

async function handleHealth(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const uptimeSec = Math.floor(process.uptime());
  sendJson(res, 200, { ok: true, uptimeSec });
  logRequest(req, 200);
}

async function handleListAudits(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  const limitParam = Number(url.searchParams.get('limit') ?? 50);
  const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(limitParam, 500)) : 50;
  const audits = await listAudits(limit);
  sendJson(res, 200, audits);
  logRequest(req, 200);
}

async function handleGetAudit(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = new URL(req.url ?? '', `http://localhost:${PORT}`).pathname;
  const address = pathname.split('/').pop() ?? '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    sendJson(res, 400, { error: 'invalid address' });
    logRequest(req, 400);
    return;
  }

  const audit = await getAudit(address);
  if (!audit) {
    sendJson(res, 404, { error: 'not found' });
    logRequest(req, 404);
    return;
  }

  sendJson(res, 200, audit);
  logRequest(req, 200);
}

async function handleSSE(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    // No Access-Control-Allow-Origin here on purpose: the dashboard
    // fetches this feed same-origin, and a wildcard would let any
    // website the user visits read the live feed (including alerts
    // and audit errors) from the user's own browser.
  });

  res.write(': connected\n\n');
  sseClients.add(res);

  req.on('close', () => {
    sseClients.delete(res);
  });

  logRequest(req, 200);
}

async function handleOnDemandAudit(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let address: string;
  try {
    const parsed = JSON.parse(await readBody(req));
    address = parsed?.address;
  } catch (error) {
    sendBodyError(req, res, error);
    return;
  }

  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    sendJson(res, 400, { error: 'invalid address' });
    logRequest(req, 400);
    return;
  }

  const checksumAddress = getAddress(address);

  // Check for fresh cached audit (< 1 hour)
  const cached = await getAudit(checksumAddress);
  if (cached) {
    const age = Date.now() - new Date(cached.updatedAt).getTime();
    if (age < 3600_000) {
      sendJson(res, 200, cached);
      logRequest(req, 200);
      return;
    }
  }

  // Check in-flight
  const key = checksumAddress.toLowerCase();
  if (inFlight.has(key)) {
    try {
      const audit = await inFlight.get(key)!;
      sendJson(res, 200, audit);
      logRequest(req, 200);
      return;
    } catch {
      // Fall through to run new audit
    }
  }

  // Cap concurrent on-demand audits: each one costs several RPC calls
  // and up to 60s, and the map is keyed by address, so distinct
  // addresses would otherwise start an unbounded number of audits.
  // A request for an address that is already running still joins it.
  const MAX_CONCURRENT_ON_DEMAND_AUDITS = 10;
  if (!inFlight.has(key) && inFlight.size >= MAX_CONCURRENT_ON_DEMAND_AUDITS) {
    sendJson(res, 503, { error: 'too many concurrent on-demand audits, try again shortly' });
    logRequest(req, 503);
    return;
  }

  // Start on-demand audit with 60s timeout
  const auditPromise = (async () => {
    try {
      const analysis = await analyzeToken(publicClient, checksumAddress);
      const simulation = await simulateTrade(publicClient, checksumAddress, { ethAmount: '0.01' });
      const { score, verdict, checks } = scoreAudit(analysis, simulation);

      const audit: Audit = {
        address: checksumAddress,
        chainId: 1,
        poolAddress: null,
        pairType: 'manual',
        liquidityUsd: null,
        name: analysis.name,
        symbol: analysis.symbol,
        score,
        verdict,
        checks,
        simulation,
        goplus: analysis.goplus,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        source: 'on-demand',
      };

      await saveAudit(audit);
      broadcast(audit);
      return audit;
    } catch (error) {
      throw new Error(`Engine error: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => reject(new Error('on-demand audit timeout after 60s')), 60000);
  });

  inFlight.set(key, auditPromise);

  try {
    const audit = await Promise.race([auditPromise, timeoutPromise]);
    sendJson(res, 200, audit);
    logRequest(req, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    // Upstream errors can contain the RPC URL with its API key; strip
    // URLs before the text reaches a client.
    sendJson(res, 502, { error: redactUrls(message) });
    logRequest(req, 502);
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    inFlight.delete(key);
  }
}

async function handleListEip7702Alerts(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  const limitParam = url.searchParams.get('limit');
  let limit = 50;
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isNaN(parsed)) {
      limit = Math.max(1, Math.min(parsed, 200));
    }
  }
  const alerts = await listEip7702Alerts(limit);
  sendJson(res, 200, { alerts });
  logRequest(req, 200);
}

async function handleListWatchlist(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const state = await loadWatchlist();
  sendJson(res, 200, {
    wallets: state.wallets,
    findings: state.findings,
    updatedAt: state.updatedAt,
  });
  logRequest(req, 200);
}

// Chain directory for the dashboard: slug, name and block explorer
// per chain, so every alert card links the wallet, the delegate and
// the tx hash to the right explorer instead of hardcoding Etherscan.
async function handleListChains(req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, {
    chains: CHAINS.map((c) => ({
      slug: c.slug,
      name: c.name,
      chainId: c.chainId,
      explorer: c.explorer,
    })),
  });
  logRequest(req, 200);
}

async function handleCheckDelegation(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  let address = url.searchParams.get('address') ?? '';

  // Also accept JSON body if query param is absent
  if (!address && req.method === 'POST') {
    try {
      const parsed = JSON.parse(await readBody(req));
      address = parsed?.address ?? '';
    } catch (error) {
      sendBodyError(req, res, error);
      return;
    }
  }

  if (!address) {
    sendJson(res, 400, { error: 'missing address' });
    logRequest(req, 400);
    return;
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    sendJson(res, 400, { error: 'invalid address' });
    logRequest(req, 400);
    return;
  }

  const checksumAddress = getAddress(address);

  try {
    // Call checkDelegation with the server's publicClient
    const result = await checkDelegation(publicClient, checksumAddress);

    if (result.delegated === null) {
      // The account code could not be read: the answer is unknown, not
      // "not delegated". A 502 says so plainly instead of reporting the
      // address as safe.
      sendJson(res, 502, { error: 'could not read account code (RPC unavailable): delegation status unknown' });
      logRequest(req, 502);
      return;
    }

    if (!result.delegated) {
      sendJson(res, 200, {
        address: checksumAddress,
        delegated: false,
        delegate: null,
        level: null,
        reason: 'No delegation code on this address',
      });
      logRequest(req, 200);
      return;
    }

    // Delegated - determine alert level. The allowlist is checked
    // first inside decideCheckDelegationLevel: a mass-delegation
    // signal never overrides an allowlisted delegate (live bug found
    // 2 Dec 2026: the old code checked the mass store first, so an
    // EOA on the allowlisted Base EIP7702Proxy got CRITICAL).
    const delegate = result.delegate!;
    const existingAlerts = await listEip7702Alerts(200);
    const hasMassDelegationAlert = existingAlerts.some(
      (a) => a.kind === 'mass-delegation' && a.delegate.toLowerCase() === delegate.toLowerCase()
    );
    const { level, reason } = decideCheckDelegationLevel({ delegate, hasMassDelegationAlert });

    // Save a 'delegated-eoa' alert
    const alert: Eip7702Alert = {
      id: `manual:${checksumAddress}`,
      level,
      kind: 'delegated-eoa',
      eoa: checksumAddress,
      delegate,
      reason,
      txHash: null,
      blockNumber: null,
      createdAt: new Date().toISOString(),
    };
    await saveEip7702Alert(alert);

    sendJson(res, 200, {
      address: checksumAddress,
      delegated: true,
      delegate,
      level,
      reason,
    });
    logRequest(req, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    // Upstream errors can contain the RPC URL with its API key; strip
    // URLs before the text reaches a client.
    sendJson(res, 502, { error: redactUrls(message) });
    logRequest(req, 502);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new BodyTooLargeError();
    }
    body += chunk;
  }
  return body;
}

// Largest POST body the server accepts. Every legitimate request here
// is a small JSON object (an address, an agent, one alert + decision),
// so 1 MB leaves ample room while a runaway upload cannot grow the
// process memory without bound.
const MAX_BODY_BYTES = 1_000_000;

class BodyTooLargeError extends Error {
  constructor() {
    super('request body too large');
  }
}

// A body read can fail two ways: malformed JSON (400) or a body over
// the cap (413). Both handlers share this so the distinction is made
// in one place.
function sendBodyError(req: IncomingMessage, res: ServerResponse, error: unknown): void {
  if (error instanceof BodyTooLargeError) {
    sendJson(res, 413, { error: 'request body too large' });
    logRequest(req, 413);
  } else {
    sendJson(res, 400, { error: 'invalid json' });
    logRequest(req, 400);
  }
}

// Constant-time token comparison, so the check does not leak how much
// of a wrong token matches. timingSafeEqual throws when the buffers
// differ in length, hence the length check first.
export function isValidBearerToken(auth: string, token: string): boolean {
  const expected = `Bearer ${token}`;
  const authBuf = Buffer.from(auth);
  const expectedBuf = Buffer.from(expected);
  if (authBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(authBuf, expectedBuf);
}

// CSRF gate for POSTs. The server binds loopback, but the user's own
// browser runs on that machine, so any website they visit can POST to
// it: loopback limits the network, not the browser origin. A same-origin
// browser request carries an Origin (or Referer) that matches the
// server's own host. A scripted client (curl, the dashboard fetch)
// sends no Origin but sets Content-Type: application/json, which a
// plain HTML form cannot send without a preflight the server never
// answers. Either signal is enough; a form POST from a foreign site
// has neither.
export function isSafePostRequest(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (host) {
    const expected = `http://${host}`;
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin === expected) return true;
    const referer = req.headers.referer;
    if (typeof referer === 'string') {
      try {
        if (new URL(referer).origin === expected) return true;
      } catch {
        // Fall through to the Content-Type check.
      }
    }
  }
  const contentType = req.headers['content-type'] ?? '';
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

function isValidPolicy(policy: unknown): policy is Policy {
  if (!policy || typeof policy !== 'object') return false;
  const p = policy as Record<string, unknown>;
  if (
    !Array.isArray(p.allowDelegates) ||
    !p.allowDelegates.every(
      (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a),
    )
  ) {
    return false;
  }
  if (typeof p.denyChainIdZero !== 'boolean') return false;
  if (typeof p.denyUnverified !== 'boolean') return false;
  if (typeof p.denyAllDelegation !== 'boolean') return false;
  if (
    p.defaultDecision !== 'ALLOW' &&
    p.defaultDecision !== 'WARN' &&
    p.defaultDecision !== 'BLOCK'
  ) {
    return false;
  }
  const actionMap = p.actionMap as Record<string, unknown> | null;
  if (!actionMap || typeof actionMap !== 'object') return false;
  if (
    typeof actionMap.ALLOW !== 'string' ||
    typeof actionMap.WARN !== 'string' ||
    typeof actionMap.BLOCK !== 'string'
  ) {
    return false;
  }
  if (
    p.maxDelegateAgeBlocks !== undefined &&
    (typeof p.maxDelegateAgeBlocks !== 'number' ||
      !Number.isFinite(p.maxDelegateAgeBlocks) ||
      p.maxDelegateAgeBlocks < 0)
  ) {
    return false;
  }
  return true;
}

// Agent memory entries are read by recordDelegation/recordRevocation,
// which call .toLowerCase() on each entry's delegate/address. A malformed
// entry (for example {delegate: null}) stored at upsert time broke
// recordDelegation on every alert for that agent, so entries are
// validated here, at the door, in both handlers that accept memory.
function isValidMemory(memory: unknown): memory is WalletAgent['memory'] {
  if (!memory || typeof memory !== 'object') return false;
  const m = memory as WalletAgent['memory'];
  if (!Array.isArray(m.delegations) || !Array.isArray(m.revoked)) return false;
  if (typeof m.keyCompromised !== 'boolean') return false;
  for (const entry of m.delegations) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as { delegate?: unknown }).delegate !== 'string' ||
      !/^0x[0-9a-fA-F]{40}$/.test((entry as { delegate: string }).delegate) ||
      ((entry as { blockNumber?: unknown }).blockNumber !== null &&
        typeof (entry as { blockNumber?: unknown }).blockNumber !== 'number')
    ) {
      return false;
    }
  }
  for (const entry of m.revoked) {
    if (typeof entry !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(entry)) {
      return false;
    }
  }
  return true;
}

async function handleListAgents(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const agents = listAgents();
  const decisions = await listAgentDecisions(200);
  const out = agents.map((agent) => ({
    ...agent,
    lastDecision:
      decisions.find(
        (d) => d.agentAddress.toLowerCase() === agent.address.toLowerCase(),
      ) ?? null,
  }));
  sendJson(res, 200, { agents: out });
  logRequest(req, 200);
}

async function handleUpsertAgent(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
  } catch (error) {
    sendBodyError(req, res, error);
    return;
  }

  const address = parsed?.address;
  const owner = parsed?.owner;
  const policy = parsed?.policy;
  if (
    typeof address !== 'string' ||
    !/^0x[0-9a-fA-F]{40}$/.test(address) ||
    (owner !== 'personal' && owner !== 'degen' && owner !== 'exchange') ||
    !isValidPolicy(policy)
  ) {
    sendJson(res, 400, { error: 'invalid agent: address, owner and complete policy are required' });
    logRequest(req, 400);
    return;
  }

  const memory = parsed?.memory as WalletAgent['memory'] | undefined;
  if (memory !== undefined && !isValidMemory(memory)) {
    sendJson(res, 400, { error: 'invalid agent memory' });
    logRequest(req, 400);
    return;
  }

  const agent: WalletAgent = {
    address: getAddress(address),
    owner,
    policy,
    memory: memory ?? { delegations: [], revoked: [], keyCompromised: false },
  };
  upsertAgent(agent);
  sendJson(res, 200, { agent });
  logRequest(req, 200);
}

async function handleListAgentDecisions(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  const limitParam = url.searchParams.get('limit');
  let limit = 50;
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isNaN(parsed)) {
      limit = Math.max(1, Math.min(parsed, 200));
    }
  }
  const decisions = await listAgentDecisions(limit);
  sendJson(res, 200, { decisions });
  logRequest(req, 200);
}

async function handleExplain(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
  } catch (error) {
    sendBodyError(req, res, error);
    return;
  }

  const alert = parsed?.alert as Eip7702Alert | undefined;
  const decision = parsed?.decision;
  const policy = parsed?.policy;
  if (
    !alert ||
    typeof alert !== 'object' ||
    typeof alert.reason !== 'string' ||
    (decision !== 'ALLOW' && decision !== 'WARN' && decision !== 'BLOCK') ||
    !isValidPolicy(policy)
  ) {
    sendJson(res, 400, { error: 'invalid explain input: alert, decision and complete policy are required' });
    logRequest(req, 400);
    return;
  }

  const memory = parsed?.memory as WalletAgent['memory'] | undefined;
  if (!isValidMemory(memory)) {
    sendJson(res, 400, { error: 'invalid explain input: memory is required' });
    logRequest(req, 400);
    return;
  }

  const rawFacts = parsed?.facts as
    | { chainId?: string | number | bigint; delegate?: string; bytecodeSize?: number; verification?: 'verified' | 'unknown'; delegateAgeBlocks?: number | null }
    | undefined;
  let facts: AlertFacts | undefined = undefined;
  if (rawFacts !== undefined && rawFacts !== null) {
    try {
      facts = {
        chainId:
          typeof rawFacts.chainId === 'bigint'
            ? rawFacts.chainId
            : BigInt(rawFacts.chainId as string | number),
        delegate: String(rawFacts.delegate ?? ''),
        bytecodeSize: Number(rawFacts.bytecodeSize ?? 0),
        verification: rawFacts.verification === 'verified' ? 'verified' : 'unknown',
        delegateAgeBlocks:
          rawFacts.delegateAgeBlocks === undefined
            ? null
            : rawFacts.delegateAgeBlocks,
      };
    } catch {
      sendJson(res, 400, { error: 'invalid explain input: facts.chainId is not a valid integer' });
      logRequest(req, 400);
      return;
    }
  }

  const ruleIds = Array.isArray(parsed?.ruleIds)
    ? (parsed.ruleIds as unknown[]).filter(
        (id): id is string => typeof id === 'string',
      )
    : [];
  const agentAddress =
    typeof parsed?.agentAddress === 'string' ? parsed.agentAddress : '';

  // explain() falls back to the template when no explainer endpoint is
  // configured, so this endpoint is safe to call without an API key.
  const result = await explain({
    alert,
    decision,
    ruleIds,
    policy,
    memory,
    facts,
    agentAddress,
  });
  sendJson(res, 200, result);
  logRequest(req, 200);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await handleRequestInner(req, res);
  } catch (error) {
    // A handler must never take the process down with it. Before this
    // guard, a single malformed request (an absolute-form target with
    // an invalid port, which makes new URL throw) crashed the server
    // with an uncaught exception. Answer 500 and keep serving.
    console.error('[server] unhandled request error:', error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'internal error' });
    } else {
      res.destroy();
    }
    logRequest(req, 500);
  }
}

async function handleRequestInner(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let url: string;
  try {
    url = new URL(req.url ?? '/', `http://localhost:${PORT}`).pathname;
  } catch {
    sendJson(res, 400, { error: 'invalid url' });
    logRequest(req, 400);
    return;
  }

  // POST endpoints change state or spend resources (on-demand audits
  // cost RPC calls, agent registration rewrites policies, the
  // explainer can spend LLM credits), so they are CSRF-gated first
  // (a foreign site must not be able to POST to them from the user's
  // own browser) and need a shared secret when DASHBOARD_TOKEN is set.
  // GET endpoints stay open: they only read dashboard data. When the
  // token is unset, POSTs work as before, and the loopback bind above
  // is what keeps them private from the network.
  if (req.method === 'POST' && url.startsWith('/api/')) {
    if (!isSafePostRequest(req)) {
      sendJson(res, 403, { error: 'forbidden: cross-origin POST rejected' });
      logRequest(req, 403);
      return;
    }
    const token = process.env.DASHBOARD_TOKEN;
    if (token) {
      const auth = req.headers.authorization ?? '';
      if (!isValidBearerToken(auth, token)) {
        sendJson(res, 401, { error: 'unauthorized: DASHBOARD_TOKEN required' });
        logRequest(req, 401);
        return;
      }
    }
    if (isPostRateLimited()) {
      sendJson(res, 429, { error: 'too many requests: POST rate limit reached, try again in a minute' });
      logRequest(req, 429);
      return;
    }
  }

  if (url === '/api/health' && req.method === 'GET') {
    await handleHealth(req, res);
    return;
  }

  if (url === '/api/audits' && req.method === 'GET') {
    await handleListAudits(req, res);
    return;
  }

  if (url.startsWith('/api/audits/') && req.method === 'GET') {
    await handleGetAudit(req, res);
    return;
  }

  if (url === '/api/events' && req.method === 'GET') {
    await handleSSE(req, res);
    return;
  }

  if (url === '/api/audit' && req.method === 'POST') {
    await handleOnDemandAudit(req, res);
    return;
  }

  if (url === '/api/eip7702-alerts' && req.method === 'GET') {
    await handleListEip7702Alerts(req, res);
    return;
  }

  if (url === '/api/check-delegation' && req.method === 'POST') {
    await handleCheckDelegation(req, res);
    return;
  }

  if (url === '/api/watchlist' && req.method === 'GET') {
    await handleListWatchlist(req, res);
    return;
  }

  if (url === '/api/chains' && req.method === 'GET') {
    await handleListChains(req, res);
    return;
  }

  if (url === '/api/agents' && req.method === 'GET') {
    await handleListAgents(req, res);
    return;
  }

  if (url === '/api/agents' && req.method === 'POST') {
    await handleUpsertAgent(req, res);
    return;
  }

  if (url === '/api/agent-decisions' && req.method === 'GET') {
    await handleListAgentDecisions(req, res);
    return;
  }

  if (url === '/api/explain' && req.method === 'POST') {
    await handleExplain(req, res);
    return;
  }

  // Static file serving
  if (await serveStatic(req, res)) {
    return;
  }

  sendJson(res, 404, { error: 'not found' });
  logRequest(req, 404);
}

export function createServer() {
  const server = createHttpServer(handleRequest);
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createServer();
  server.on('error', (err) => {
    console.error(`Failed to start server on port ${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, getListenHost(), () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

export { broadcast };
