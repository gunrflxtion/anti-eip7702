# Honeypot Detector — Dashboard Report

## Overview
This document describes the web-facing dashboard for the honeypot-detector project (ETHGlobal Agentic Markets hackathon). The dashboard provides a polished, dark security-ops themed UI for live Uniswap token risk scanning on Ethereum mainnet.

## Files Created
- `src/server.ts` — Node.js HTTP server (no framework) with API endpoints and static file serving
- `public/index.html` — Dashboard HTML structure
- `public/app.js` — Dashboard vanilla JS application (ES modules)
- `public/style.css` — Dark theme styling, responsive down to 390px

## API Endpoints

### GET /api/health
Returns server health and uptime.
```
Response: { "ok": true, "uptimeSec": 123 }
```

### GET /api/audits?limit=50
Returns list of recent audits (newest first), capped at 500 entries.
```
Response: Audit[]
```

### GET /api/audits/:address
Returns a single audit by contract address (checksummed or lowercase).
```
Response: Audit | 404 { error: "not found" } | 400 { error: "invalid address" }
```

### GET /api/events (Server-Sent Events)
Streams new audits in real-time as they are saved.
- Connection: `Content-Type: text/event-stream`
- Each event: `data: <audit JSON>\n\n`
- Heartbeat: `: heartbeat\n\n` every 25 seconds
- Auto-reconnect handled by browser EventSource
- Fallback: 5s polling in dashboard JS if SSE fails

### POST /api/audit
On-demand token audit.
```
Request: { "address": "0x..." }
Validation: Must match /^0x[0-9a-fA-F]{40}$/
Response: Audit | 400 { error } | 502 { error }
```

**On-demand audit flow:**
1. Validate address format (400 if invalid)
2. Check store for fresh audit (< 1 hour old) — return cached if found
3. Check in-flight map for concurrent request — await if running
4. Run engine pipeline: `analyzeToken` → `simulateTrade` → `scoreAudit`
5. Build Audit object (chainId=1, poolAddress=null, pairType='manual', source='on-demand')
6. Save to store, broadcast via SSE, return to client
7. 60s timeout guard; engine errors return 502 with message

## SSE Design
- **Server**: `src/server.ts` maintains a `Set<ServerResponse>` of connected clients
- **Broadcast**: `broadcast(audit)` function exported for `src/index.ts` (listener) to call
- **Heartbeat**: Comment line `: heartbeat\n\n` every 25s prevents proxy timeouts
- **Cleanup**: `req.on('close')` removes client from set
- **Dashboard**: Uses `EventSource` with 5s polling fallback (`/api/audits`) if SSE fails

## Running the Server
```bash
# Development
npx tsx src/server.ts

# Production (after build)
node dist/server.js

# Environment
PORT=3000  # default
```

Server logs each request: `ISO_TIMESTAMP METHOD PATH STATUS`

## UI Features

### Header
- Product name: "Honeypot Detector"
- Subtitle: "Live Uniswap token risk scanner — Ethereum mainnet"
- Live status dot (green=connected, red=error, gray=connecting)
- Audit count badge

### On-Demand Audit Form
- Input with client-side validation (0x + 40 hex)
- "Audit" button with loading spinner
- Loading state: "Auditing on-chain, this takes 10-30s..."
- Error state with retry
- Success: adds audit to top of feed, auto-expands details

### Live Audit Feed
- Table/card layout, newest first
- Auto-updates via SSE (5s polling fallback)
- Each card shows:
  - Token name/symbol (or short address)
  - Score (0-100) with color coding
  - Verdict badge: SAFE (green), RISKY (amber), HONEYPOT (red)
  - Relative timestamp
  - "Details" toggle

### Detail View (expandable)
- **Checks**: Every check with label, status icon (pass/warn/fail/unknown), detail text
- **Simulation**: Buy/sell OK, taxes, sell reverted flag, amounts
- **GoPlus**: Honeypot flag, taxes, owner, holder count
- **Metadata**: Address, chainId, poolAddress, pairType, liquidity, source, timestamps
- `sample: true` audits clearly labeled "SAMPLE" badge

### Empty State
- "No audits yet — the listener is watching for new pools. Try an on-demand audit below."

### Responsive Design
- Works at 390px width (mobile)
- Stacked layout, no horizontal overflow
- Font size scales down on small screens

### Theme
- Dark security-ops: `#0d0d0d` background, `#161616` elevated, `#1a1a1a` cards
- Verdict colors: SAFE `#52c41a`, RISKY `#faad14`, HONEYPOT `#ff4d4f`
- No external fonts, no CDN dependencies, works offline except API calls

## Curl Verification Results

### Health Check
```bash
curl http://localhost:3000/api/health
# {"ok":true,"uptimeSec":2}
```

### Empty Audits List
```bash
curl http://localhost:3000/api/audits
# []
```

### Invalid Address (400)
```bash
curl -X POST http://localhost:3000/api/audit -H "Content-Type: application/json" -d '{"address": "invalid"}'
# {"error":"invalid address"}
```

### On-Demand Audit — USDC (SAFE)
```bash
curl -X POST http://localhost:3000/api/audit -H "Content-Type: application/json" -d '{"address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"}'
# Returns full Audit object:
# - address: 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
# - name: "USD Coin", symbol: "USDC"
# - score: 0, verdict: "SAFE"
# - checks: 11 checks (8 static + 3 simulation), all pass
# - simulation: buyOk=true, sellOk=true, buyTaxPct=0.3, sellTaxPct=0.3, sellReverted=false
# - goplus: isHoneypot=false, buyTax=0, sellTax=0, holderCount=9496657
# - source: "on-demand"
```

### Get Audit by Address
```bash
curl http://localhost:3000/api/audits/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
# Returns same audit object
```

### SSE Stream
```bash
curl -N http://localhost:3000/api/events
# : connected
# (then pushes data: <audit JSON> on each new audit)
```

### Static Files
```bash
curl http://localhost:3000/         # index.html
curl http://localhost:3000/app.js   # JavaScript
curl http://localhost:3000/style.css # CSS
```

## Integration Notes for Coordinator

1. **Broadcast Function**: `broadcast(audit)` is exported from `src/server.ts`. The listener (`src/index.ts`) should import and call it when a new audit is saved from live pool detection:
   ```typescript
   import { broadcast } from './server.js';
   // ... after saveAudit(audit) ...
   broadcast(audit);
   ```

2. **Shared Store**: Audits are stored in `data/audits.json` via `src/store.ts`. Both server and listener use the same store functions.

3. **Engine Functions**: Server uses exact exports from other lanes:
   - `analyzeToken` from `src/analyzer.ts`
   - `simulateTrade` from `src/simulator.ts`
   - `scoreAudit` from `src/scorer.ts`
   - Types from `src/types.ts`

4. **No New Dependencies**: Server uses only Node built-ins (`http`, `fs`, `path`, `url`) and existing deps (`viem`).

5. **Port**: Defaults to 3000, configurable via `PORT` env var.

## Quality Gates Passed
- ✅ `npx tsc --noEmit` — zero TypeScript errors
- ✅ All API endpoints functional (health, audits list, single audit, SSE, on-demand)
- ✅ Invalid address returns 400
- ✅ USDC audit returns SAFE with real data
- ✅ Static files served with correct content types
- ✅ SSE streams with heartbeat
- ✅ Dashboard loads and functions offline except API calls
