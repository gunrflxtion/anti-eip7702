import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { createPublicClient, http, fallback, getAddress } from 'viem';
import { loadEnv } from './env.js';
import { mainnet } from 'viem/chains';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAudits, getAudit, saveAudit, listEip7702Alerts, saveEip7702Alert } from './store.js';
import { analyzeToken } from './analyzer.js';
import { simulateTrade } from './simulator.js';
import { scoreAudit } from './scorer.js';
import type { Audit, Eip7702Alert, AlertLevel } from './types.js';
import { checkDelegation, assessDelegationLevel, isKnownGoodDelegate } from './eip7702Alert.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT ?? 3000);

loadEnv();

const RPC_URL = process.env.RPC_URL ?? 'https://ethereum.publicnode.com';
const RPC_URL_FALLBACK = process.env.RPC_URL_FALLBACK ?? 'https://eth.drpc.org';

const publicClient = createPublicClient({
  chain: mainnet,
  transport: fallback([http(RPC_URL), http(RPC_URL_FALLBACK)]),
});

// In-flight map for concurrent on-demand audits
const inFlight = new Map<string, Promise<Audit>>();

// SSE clients set
const sseClients = new Set<ServerResponse>();

function broadcast(audit: Audit): void {
  const data = `data: ${JSON.stringify(audit)}\n\n`;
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
  const data = `event: eip7702-alert\ndata: ${JSON.stringify(alert)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      // Client disconnected, will be cleaned up on close
    }
  }
}

// Send SSE heartbeat comment every 25s
setInterval(() => {
  const heartbeat = ': heartbeat\n\n';
  for (const client of sseClients) {
    try {
      client.write(heartbeat);
    } catch {
      // Ignore
    }
  }
}, 25000);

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
  res.end(JSON.stringify(body));
}

async function handleHealth(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const uptimeSec = Math.floor(process.uptime());
  sendJson(res, 200, { ok: true, uptimeSec });
  logRequest(req, 200);
}

async function handleListAudits(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  const limit = Number(url.searchParams.get('limit') ?? 50);
  const audits = await listAudits(Math.min(limit, 500));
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
    'Access-Control-Allow-Origin': '*',
  });

  res.write(': connected\n\n');
  sseClients.add(res);

  req.on('close', () => {
    sseClients.delete(res);
  });

  logRequest(req, 200);
}

async function handleOnDemandAudit(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }

  let address: string;
  try {
    const parsed = JSON.parse(body);
    address = parsed?.address;
  } catch {
    sendJson(res, 400, { error: 'invalid json' });
    logRequest(req, 400);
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

  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('on-demand audit timeout after 60s')), 60000);
  });

  inFlight.set(key, auditPromise);

  try {
    const audit = await Promise.race([auditPromise, timeoutPromise]);
    sendJson(res, 200, audit);
    logRequest(req, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    sendJson(res, 502, { error: message });
    logRequest(req, 502);
  } finally {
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

async function handleCheckDelegation(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', `http://localhost:${PORT}`);
  let address = url.searchParams.get('address') ?? '';

  // Also accept JSON body if query param is absent
  if (!address && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    if (body) {
      try {
        const parsed = JSON.parse(body);
        address = parsed?.address ?? '';
      } catch {
        sendJson(res, 400, { error: 'invalid json' });
        logRequest(req, 400);
        return;
      }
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

    // Delegated - determine alert level
    const delegate = result.delegate!;
    const existingAlerts = await listEip7702Alerts(200);
    const massDelegationAlert = existingAlerts.find(
      (a) => a.kind === 'mass-delegation' && a.delegate.toLowerCase() === delegate.toLowerCase()
    );

    let level: AlertLevel;
    let reason: string;

    if (massDelegationAlert) {
      level = 'critical';
      reason = `Mass delegation detected: ${delegate} has ${massDelegationAlert.reason}`;
    } else if (isKnownGoodDelegate(delegate)) {
      level = 'low';
      reason = `Delegate ${delegate} is on the allowlist of known good delegates (for example Coinbase or MetaMask wallets), so this delegation looks like a normal wallet setup and needs no action`;
    } else {
      // On-demand check: no window history, fresh/unverified delegate = HIGH
      const assessment = assessDelegationLevel({
        delegate,
        massCount: 0,
        firstSeenRecently: true,
      });
      level = assessment.level;
      reason = assessment.reason;
    }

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
    sendJson(res, 502, { error: message });
    logRequest(req, 502);
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`).pathname;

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
  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

export { broadcast };
