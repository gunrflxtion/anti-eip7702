# Honeypot Detector — Analyzer & Scorer Modules

## Overview

This report documents the `analyzer.ts` and `scorer.ts` modules, their check lists, weights, GoPlus failure behavior, and assumptions for integration.

---

## Files

### `src/analyzer.ts`

**Export:** `analyzeToken(client: PublicClient, address: string): Promise<AnalysisResult>`

Performs static, read-only analysis of an ERC-20 token contract on Ethereum mainnet.

**Behavior:**
- All contract reads wrapped in try/catch; failed reads become status `'unknown'`, never throw.
- Uses viem `PublicClient` with multicall-style `readContract` for metadata.
- Fetches bytecode via `getBytecode` for heuristic capability detection.
- Detects upgradeable proxies via EIP-1967 implementation slot and EIP-1167 minimal proxy bytecode prefix.
- Queries GoPlus Token Security API with 8s timeout, 3 retries with exponential backoff on 429/5xx.
- Builds `checks[]` array with predefined ids, weights, and human-readable details.

### `src/scorer.ts`

**Exports:**
- `scoreAudit(analysis: AnalysisResult, simulation: SimResult | null): { score: number; verdict: Verdict; checks: CheckResult[] }`
- `scoreFromChecks(checks: CheckResult[]): { score: number; verdict: Verdict }`

Pure functions, no I/O, no network. Merges analysis checks with simulation-derived checks, applies scoring rules and hard overrides.

---

## Check List with Weights

| Check ID | Label | Weight | Fail Condition | Warn Condition |
|----------|-------|--------|----------------|----------------|
| `goplus-honeypot` | GoPlus Honeypot Detection | 50 | GoPlus `isHoneypot=true` OR `cannotSellAll=true` | — |
| `sell-tax` | Sell Tax | 30 | Sell tax ≥ 50% | Sell tax ≥ 10% |
| `buy-tax` | Buy Tax | 15 | Buy tax ≥ 50% | Buy tax ≥ 10% |
| `owner-mint` | Owner Mint Capability | 15 | — | `canMint=true` (heuristic) |
| `owner-blacklist` | Owner Blacklist Capability | 15 | — | `canBlacklist=true` (heuristic) |
| `owner-pause` | Owner Pause Capability | 10 | — | `canPause=true` (heuristic) |
| `proxy` | Upgradeable Proxy | 10 | — | Proxy detected (EIP-1967 or minimal) |
| `max-tx` | Max Transaction Limit | 10 | — | Max tx < 5% of total supply |

**Simulation-derived checks (added by `scoreAudit`):**

| Check ID | Label | Weight | Fail Condition | Warn Condition |
|----------|-------|--------|----------------|----------------|
| `sim-buy` | Simulation: Buy | 25 | Buy reverted | — |
| `sim-sell` | Simulation: Sell | 35 | Sell reverted OR sell not ok | — |
| `sim-sell-tax` | Simulation: Sell Tax | 20 | Sell tax ≥ 90% | Sell tax ≥ 25% |

---

## Scoring Rules

1. **Base Score** = sum of weights of `fail` checks + round(half of weights of `warn` checks). `unknown` contributes 0.
2. **Score capped at 100.**
3. **Hard Overrides** (force score=100, verdict=HONEYPOT):
   - `simulation.sellReverted === true`
   - `simulation.sellTaxPct >= 90`
   - `analysis.goplus.cannotSellAll === true`
   - `analysis.goplus.isHoneypot === true`
4. **Verdict Thresholds:**
   - Score ≥ 70 → `HONEYPOT`
   - Score ≥ 40 → `RISKY`
   - Else → `SAFE`

---

## GoPlus Failure Behavior

- **Timeout:** 8 seconds per request.
- **Retries:** Up to 3 attempts with exponential backoff (1s, 2s, 4s) on HTTP 429 or 5xx.
- **Total Failure:** `goplus` field set to `null`; `goplus-honeypot` check status becomes `'unknown'` with detail "GoPlus API unavailable or no data".
- **Never throws** — analyzer completes even if GoPlus is completely unreachable.
- **Mapping:**
  - `is_honeypot` → `isHoneypot` (boolean)
  - `buy_tax` / `sell_tax` → `buyTax` / `sellTax` (percentage as float, e.g., 10.5 = 10.5%)
  - `cannot_buy` / `cannot_sell_all` → `cannotBuy` / `cannotSellAll` (boolean)
  - `owner_address` → `ownerAddress` (checksummed)
  - `holder_count` → `holderCount` (number)
  - Full raw response preserved in `raw` field.

---

## Assumptions & Heuristics

### Bytecode Selector Heuristic (Best-Effort)

The analyzer scans deployed bytecode for known function selectors as a **heuristic** for capability detection. This is **not definitive** — presence of a selector does not guarantee the function is callable or used maliciously; absence does not guarantee safety.

| Capability | Selectors Checked | Note |
|------------|-------------------|------|
| Mint | `0x40c10f19` (`mint(address,uint256)`) | Common OpenZeppelin ERC20Mintable |
| Pause | `0x8456cb59` (`pause()`) | OpenZeppelin Pausable |
| Blacklist | `0x5e1e5a01` (`blacklist(address)`), `0x8e71e0e3` (`addBlacklist(address)`) | Non-standard; many contracts use custom names (`setBlacklist`, `updateBlacklist`, etc.). Only common selectors checked. |

**Limitations:**
- False positives: Selector may exist in dead code or unused inheritance.
- False negatives: Contracts using non-standard selector names, proxy implementations (bytecode is proxy's, not implementation's), or obfuscated code.
- **Always documented** in check detail as "(heuristic: ... selector in bytecode)".

### Proxy Detection

- **EIP-1967:** Reads implementation slot `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`. Non-zero = proxy.
- **EIP-1167 (Minimal Proxy):** Checks bytecode prefix `0x363d3d373d3d3d363d73`.
- Does **not** recurse into implementation contract for bytecode analysis (would require additional RPC calls).

### Max Transaction Limit

Tries common getter names: `maxTxAmount()`, `_maxTxAmount()`, `maxTransactionAmount()`, `maxTxPercent()`. First successful read used. Expressed as percentage of `totalSupply()`. If totalSupply is 0 or unreadable, result is `null`.

### Taxes

Tries on-chain getters: `buyTax()`/`sellTax()` and `_buyTax()`/`_sellTax()` (assumed basis points, divided by 100 for percentage). **GoPlus values preferred** when available (merged in check logic: `analysis.sellTaxPct ?? goplus?.sellTax`).

### Owner Renounced

If `owner()` returns zero address (`0x000...0000`), `owner-mint` check status is `pass` with detail "Ownership renounced (zero address)".

---

## Integration Notes for Coordinator

1. **`analyzeToken` is async and requires a viem `PublicClient`** configured for Ethereum mainnet (chainId 1). RPC URL via `RPC_URL` env var.
2. **`scorer.ts` is pure** — can be used standalone for testing or offline scoring.
3. **`AnalysisResult.checks`** always contains all 9 base checks (never empty). Simulation checks appended by `scoreAudit`.
4. **GoPlus API** is free, no key required. Base URL configurable via `GOPLUS_API` env (default: `https://api.gopluslabs.io/api/v1`).
5. **No mutations** — analyzer is read-only; scorer has no side effects.
6. **TypeScript strict mode** — all types from `src/types.ts` matched exactly.
7. **Tests:**
   - `test/scorer.test.ts`: 7 pure unit tests (no network), covers all verdicts and hard overrides.
   - `test/analyzer.test.ts`: 1 live integration test against USDC (30s timeout), verifies metadata, non-empty checks, no throws.
8. **Run tests:** `npx tsx test/scorer.test.ts` and `npx tsx test/analyzer.test.ts`.
9. **Type check:** `npx tsc --noEmit` passes with zero errors.

---

## Example Output (USDC)

```json
{
  "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "name": "USD Coin",
  "symbol": "USDC",
  "decimals": 6,
  "owner": "0x0000000000000000000000000000000000000000",
  "isProxy": false,
  "canMint": false,
  "canPause": false,
  "canBlacklist": false,
  "buyTaxPct": null,
  "sellTaxPct": null,
  "maxTxPct": null,
  "checks": [
    { "id": "goplus-honeypot", "status": "pass", "weight": 50, ... },
    { "id": "sell-tax", "status": "unknown", "weight": 30, ... },
    ...
  ],
  "goplus": { "isHoneypot": false, "buyTax": 0, "sellTax": 0, ... }
}
```

Score for USDC with clean simulation: **0 (SAFE)**.
---

## Coordinator addition (1 Dec 2026): holder-concentration check

The CRD case (documented honeypot, DexSheet 29 Nov 2026) exposed a gap: the
owner held 96.3% of supply across 2 holders, yet the engine scored it SAFE
because no check looked at distribution. Added `holder-concentration`
(weight 40, from GoPlus `owner_percent` + `holder_count`):

- fail if owner holds >= 90% of supply OR holder count <= 3
- warn if owner holds >= 50% OR holder count <= 10
- unknown if GoPlus has no distribution data

CRD now scores RISKY (concentration fail 40 + owner-mint warn 8 = 48).
The simulator still cannot test tokens with no direct WETH route (CRD trades
against USDT); that limitation is documented in the README.
