# ANTI EIP-7702

Real-time alerts for EIP-7702 delegation attacks, with a honeypot detector for new Uniswap tokens built in.

One signature can hand your wallet to someone else's contract. That is what EIP-7702 does since the Pectra upgrade: an ordinary wallet can delegate to a contract, and from then on that contract's code runs as the wallet. Legit wallets use it for smart-account upgrades. Drainers use it to install sweepers that forward everything sent to the wallet straight to the attacker.

This project watches Ethereum mainnet live and raises an alert the moment a dangerous delegation pattern shows up. It also scores every new Uniswap token pool for honeypot risk in the same dashboard.

## Two modes

| | Engine only (default) | Agents on (`MODE=agents`) |
| --- | --- | --- |
| What runs | The deterministic rule engine watches the chain and pushes alerts to the live feed. | The same engine, plus three demo wallet agents that evaluate every alert against their own policy. |
| Decisions | Alert levels only (CRITICAL, HIGH, MEDIUM, LOW). | Each agent returns ALLOW, WARN, or BLOCK, with a headline, the rules that fired, and the action its policy allows. |
| LLM | Not used. | Optional explainer only. It rewords the engine decision in plain language; it never changes the decision or the action. With no `EXPLAINER_API_URL` set, agents fall back to a template and the source is reported as `fallback`, which is the same decision the engine made. |
| Dashboard | EIP-7702 alerts tab and the Bonus scanner tab. | Same, plus a "My Agents" panel with each agent, a short summary of its policy, its last decision, the action, and the source (engine, llm, or fallback). |

Router semantics: one agent is one policy profile, and the feed is chain-wide, so every policy evaluates every event. In the demo the same delegation is evaluated three different ways at once; that is the point of the demo. In real use you register your own wallet, and decisions by other agents about addresses that are not yours still show up because the feed is chain-wide. The dashboard groups decisions per agent. Filtering by address is out of scope for this build.

`verification` is either `verified` or `unknown`, never a boolean and never `unverified`. It is `verified` only when the delegate address is on the known-good allowlist in `src/eip7702Alert.ts` (Base EIP7702Proxy, MetaMask DeleGator, Calibur v1.1, Calibur v1.0, Kernel v3.3), each entry checked against a public deployment list and against `eth_getCode` on mainnet. Anything else is `unknown`, because without an Etherscan API key there is no other honest source of verification. A delegate on the denylist is a different case and is named as such.

### What the modes do not do

Engine mode watches and alerts. It does not judge whether a delegation is safe for your wallet, and it does not stop anything. A CRITICAL alert is a warning, not protection.

Agents mode adds a judgment per wallet policy, but ALLOW, WARN, and BLOCK are labels, not on-chain effects. Nothing is revoked, paused, or moved. REVOKE, PAUSE_DEPOSITS, and MOVE_FUNDS are action names a policy allows, not transactions this code sends. No seed policy uses MOVE_FUNDS. The agent holds no private key and cannot sign anything.

The three seed agents are demos with demo addresses, not your wallets. A custom agent lives only in the in-memory registry and is gone when the server restarts. Agent memory only fills for a wallet that is actually registered here: the seed demo wallets never delegate on mainnet, so their memory stays empty in the live demo. That is the design, not a dead feature. Memory tracks the registered wallet's own delegations, and a stranger's delegation is never written into it.

The explainer LLM only writes prose. Its wording can be imprecise, but the decision, the action, and the confidence always come from the deterministic engine. With no explainer URL configured, every explanation is the fallback template, which is the same decision in plainer words.


## What it watches

| Pattern | Signal | Alert |
| --- | --- | --- |
| P1 mass sweeper | many EOAs delegate to the same contract in a short window | CRITICAL mass-delegation |
| P2 batch phishing | a type-4 tx authorizes a new delegate and moves tokens out in the same tx | CRITICAL batch-phishing |
| P3 delegated EOA called | a delegated EOA gets called by a first-time caller and tokens leave in the same tx | CRITICAL delegated-eoa |
| P4 unguarded executor | a delegate exposes a generic execute function anyone can call | HIGH executor-exposure, CRITICAL if it runs as an admin |
| P5 mass authorization | one tx carries many authorizations for one EOA to a new delegate | CRITICAL mass-authorization |
| P7 future-deposit trap | delegation to a known sweeper contract, even on a zero-balance EOA | HIGH at detection time |
| Honeypot detector | new Uniswap V2/V3 pools, static checks plus buy/sell simulation plus GoPlus | SAFE / RISKY / HONEYPOT / UNKNOWN, score 0-100 |

P6 (the same authorization replayed on another chain) is a known follow-up. This build watches one chain only, so P6 is not covered yet.

An audit with no signal at all (no contract data readable, no GoPlus record, no pool to test) returns verdict UNKNOWN, never SAFE. A check that cannot be read is reported as unknown, not as a pass.

## Why this exists

- Binance, 29 Oct 2026: about $6.3 billion left hot wallets on ten chains. On Ethereum, one transaction carried 50 EIP-7702 authorizations for a single wallet, all pointing at one freshly deployed sweeper, and about $2.5 billion moved in one call.
- 30 Nov 2026: a user lost 120.06 USDT on BNB Chain after their wallet was delegated without them remembering it. The attacker called the wallet with swap calldata and the delegated code executed it.
- Most free checkers are on-demand; this one runs continuously from startup and pushes alerts to a live feed.
- That needs one honest correction. Two tools already watch the chain and alert on their own: @globalmpc/hot-wallet-watch (free, MIT, watches block by block and pushes JSON alerts) and Chainitor (hosted, checks every 1-5 minutes, alerts to Slack, Telegram, email, or webhook). Both only watch wallets you register on a watchlist. This one has no watchlist: it watches the whole chain, so it can catch an attack on a wallet nobody registered, and it adds a 7-pattern taxonomy built from real incidents plus a honeypot detector in the same dashboard.

## How it compares

| Tool | Monitoring | Scope | Alerts | Price | Pattern taxonomy |
| --- | --- | --- | --- | --- | --- |
| @globalmpc/hot-wallet-watch | continuous, per block | wallets you register | JSON | free, MIT, self-hosted | none |
| Chainitor | hosted, checks every 1-5 minutes | wallets you register | Slack, Telegram, email, webhook | hosted | none stated |
| eip7702.app (Curvegrid) | on-demand only | one address per check | none, result on the page | free | none |
| ANTI EIP-7702 (this project) | continuous from startup | whole chain, no watchlist | live feed in the dashboard (SSE) | free, MIT, self-hosted | 7 patterns from real incidents (P1-P5, P7; P6 cross-chain replay not covered) |

The watchlist tools above are real and work. What they cannot do is find an attack on a wallet nobody registered. That is the gap this project fills, plus the honeypot detector in the same dashboard.

## Run it (under 15 minutes)

Requirements: Node.js 22 or newer. No API keys, no wallet, no funds. Everything is read-only.

```bash
git clone https://github.com/gunrflxtion/anti-eip7702.git
cd anti-eip7702
cp .env.example .env
npm install
npm start
```

Open http://localhost:3000. The dashboard opens on the EIP-7702 alert tab; the honeypot detector lives under the "Bonus scanner" tab. The `.env` file holds RPC URLs, a port number, and optional secrets: the dashboard token, the Telegram bot token, the Discord webhook URL, and the explainer API key. A paid RPC URL embeds its API key, so treat `.env` as sensitive: it is gitignored, never commit it, and never put a private key or seed phrase in it.

The server binds to loopback (`127.0.0.1`) by default, so it is only reachable over the network from the machine it runs on. That does not stop the browser on that machine: any website you visit can call the server, so POST endpoints also require a same-origin Origin (or a JSON Content-Type). If you expose it (`HOST=0.0.0.0`), set `DASHBOARD_TOKEN`: every `/api/*` POST then needs `Authorization: Bearer <token>`, and anything else gets a 401. GET endpoints stay open because they only read dashboard data.

## API

- `GET /api/health`
- `GET /api/audits` - recent token audits, newest first
- `GET /api/audits/:address` - one audit
- `POST /api/audit` with `{"address": "0x..."}` - audit one token on demand
- `GET /api/events` - live feed (server-sent events). Audits arrive with no event field; EIP-7702 alerts arrive as a named `eip7702-alert` event.
- `GET /api/eip7702-alerts?limit=50` - newest delegation alerts
- `POST /api/check-delegation` with `{"address": "0x..."}` - check one address for delegation (read-only; saves nothing when the address is not delegated; answers 502 when the account code cannot be read, instead of reporting the address as safe)
- `GET /api/agents` - demo wallet agents and the last decision per agent (agents mode only)
- `GET /api/agent-decisions?limit=50` - newest agent decisions (agents mode only)

## Notifications

Both modes send the same notifications. The default is always on and needs no setup: alerts appear in the dashboard live feed and in the console log. Decisions in agents mode also appear in the "My Agents" panel.

Optional channels only activate when their env vars are set. Put them in `.env`:

- Telegram: `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. Create a bot with @BotFather, message it once, then read your chat id from `https://api.telegram.org/bot<token>/getUpdates`.
- Discord: `DISCORD_WEBHOOK_URL`. Create it under Server Settings, Integrations, Webhooks.
- Generic webhook: `WEBHOOK_URL`. Any URL that accepts a JSON POST of the event (`kind`, `level`, `title`, `body`, optional `url`). This is also the bridge to other services: point it at a small receiver that forwards to email, Slack, or anything else that takes a JSON POST.

Each channel is tried on its own with a 5 second timeout. One channel failing never stops the others and never stops the watcher. One alert sends one notification, and one agent decision sends one notification.

Two knobs keep the channels quiet without losing anything important. `NOTIFY_MIN_LEVEL` (low, medium, high, critical; default low) drops every event below that level, so `NOTIFY_MIN_LEVEL=high` during a demo keeps LOW and MEDIUM noise out of Telegram and Discord. `NOTIFY_COOLDOWN_MS` (default 0, off) sends repeat events about the same delegate, or the same agent decision, only once per window; CRITICAL events always bypass the cooldown. The dashboard feed and the console log are not filtered: they always show everything.

WhatsApp is not in this build. The WhatsApp Business API needs a business account, verification, and approved message templates, not just an API key. A small webhook receiver that forwards to WhatsApp is the honest next step, not a fake direct integration.

## How alerts are decided

- A delegation is read from the account code: `0xef0100` followed by the delegate address.
- Levels, highest first: mass-delegation (CRITICAL), mass-authorization (CRITICAL), batch phishing (CRITICAL), first-time-caller drain (CRITICAL), known sweeper (HIGH), generic executor (HIGH), fresh unverified delegate (HIGH), otherwise MEDIUM.
- Denylist: the drainer from the 30 Nov 2026 case and the Binance Oct 2026 operator. Any call from a denylisted address to a delegated EOA is CRITICAL.
- Known executors: the Uniswap Universal Router, SwapRouter02, and V3 SwapRouter. Delegating to one is HIGH because it can run arbitrary calldata as the EOA.
- Known sweeper: the Binance Oct 2026 sweeper contract. Delegating to it is HIGH the moment it is seen, even if the EOA holds nothing yet.
- P4 uses a simple heuristic: if the delegate bytecode contains the `execute(address,uint256,bytes)` selector, the delegate can run arbitrary calls. That alone does not prove access control is missing, it only flags the shape. See `REPORT-eip7702.md` for the full coverage table and the honest limits.

## What it does NOT do

- No Etherscan verification, and no bytecode pattern matching beyond the generic-execute selector heuristic above.
- No cross-chain checks (P6).
- No automatic mitigation: it alerts, it never blocks or reverses transactions, and it never moves funds.
- No USD pricing: dollar figures in alerts come from the caller, the module does not fetch prices.
- No historical backfill: the watcher only processes blocks from startup forward.

## Tests

```bash
npm test
```

157 tests: 154 run offline with mocked clients, and 3 live tests (analyzer and simulator) need network access to mainnet RPC and GoPlus, so they only run with `LIVE_TESTS=1`. See `REPORT-eip7702.md` for the pattern-by-pattern coverage.

## License

MIT
