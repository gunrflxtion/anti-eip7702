# EIP-7702 Alert Module - Implementation Report

## Overview

The `src/eip7702Alert.ts` module provides real-time detection and alerting for EIP-7702 delegation patterns on Ethereum mainnet. It watches for authorization transactions, tracks delegated EOAs, and detects token drain patterns matching real-world attacks.

## Exports

| Export | Type | Description |
|--------|------|-------------|
| `DELEGATION_PREFIX` | `const string` | `'0xef0100'` - EIP-7702 delegation code prefix |
| `isDelegatedCode(code)` | `function` | Returns `true` if bytecode starts with delegation prefix |
| `parseDelegatedAddress(code)` | `function` | Extracts checksummed delegate address from delegation code |
| `checkDelegation(client, address)` | `async function` | Queries bytecode; returns `{ delegated, delegate, code }` |
| `assessDelegationLevel(args)` | `function` | Classifies delegation risk: `critical`/`high`/`medium` |
| `DENYLISTED_CALLERS` | `readonly string[]` | Known drainer addresses (case-insensitive) |
| `isDenylistedCaller(address)` | `function` | Checks if address is in denylist |
| `KNOWN_EXECUTORS` | `readonly string[]` | Well-known Uniswap router addresses (mainnet) |
| `isKnownExecutor(address)` | `function` | Checks if address is a known generic executor |
| `assessDelegatedCall(args)` | `function` | Classifies delegated-EOA call risk: `critical`/`high`/`low` |
| `createDelegationWatcher(options)` | `function` | Starts background watcher; returns `{ start, stop, getDelegateStats }` |

## Alert Level Rules

### `assessDelegationLevel` (for new delegations)
Priority order (highest first):
1. **CRITICAL** - `massCount >= massThreshold` (default 3): "N distinct EOAs delegated to this contract in a short window - mass-delegation pattern typical of drainers"
2. **HIGH** - `delegateIsExecutor === true`: "delegated to a generic executor (Uniswap router) - it can execute arbitrary calldata as the EOA"
3. **HIGH** - `firstSeenRecently === true`: "delegate contract first seen in recent blocks; verification status unknown (no Etherscan key configured)"
4. **MEDIUM** - default: "EOA delegated to a previously seen contract"

### `assessDelegatedCall` (for calls to delegated EOAs)
Priority order (highest first):
1. **CRITICAL** - `isDenylistedCaller(caller)`: "caller is a known drainer (denylist, 30 Nov 2026 case)"
2. **CRITICAL** - `tokenOutflow && !callerPreviouslyInteracted`: "delegated EOA's tokens left in the same transaction as a call from a first-time caller - matches the 30 Nov 2026 drain pattern"
3. **HIGH** - `tokenOutflow && callerPreviouslyInteracted`: "delegated EOA's tokens left in a call from a previously seen caller"
4. **LOW** - otherwise: "call to a delegated EOA with no token outflow"

## Real-Case Pattern (30 Nov 2026, BNB Chain)

**Incident**: Victim `0xD1a8b5B354Efa117b55b26e9682988009E948128` lost 120.06 USDT (~Rp 2 juta). Attacker `0xfC3f03FF95FA11061EF57e4C2161EAE4425f9637` called the victim address with swap calldata; because the victim was EIP-7702 delegated (to an Uniswap contract), the calldata executed as the victim and USDT was transferred out. Another user (@fakehamster_) reported losing 5k the same way.

**How it's encoded in this module**:
- **Denylist**: Attacker address added to `DENYLISTED_CALLERS` - any call from this address to a delegated EOA triggers CRITICAL.
- **Executor delegation**: Delegation to a Uniswap router (Universal Router `0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD`, SwapRouter02, V3 SwapRouter) triggers HIGH via `delegateIsExecutor`.
- **Drain detection**: Watcher tracks delegated EOAs from authorization lists. For each block, if tracked EOAs exist, it queries `Transfer` logs where `from` is a tracked EOA. For each matching log, it fetches the transaction to get the caller (`tx.from`). It maintains a set of `(caller, eoa)` pairs seen in **earlier blocks** - a caller counts as "previously interacted" only if seen in a prior block. First observation in the same block = no prior interaction.
- **Alert output**: On CRITICAL/HIGH, saves a `delegated-eoa` alert with `id: drain:<txHash>:<eoa>`, including token contract address and raw transfer value in the reason.

**Note**: The real drain happened on BNB Chain; this module watches Ethereum mainnet. The pattern is chain-agnostic. The exact delegate address in the real case was not published (only "pointed to Uniswap"), so the test fixture uses the Universal Router as an **executor example** - it is NOT the victim's actual delegate.

## What This Module Does NOT Do

- **No Etherscan verification**: Does not verify delegate contract source code or proxy status.
- **No bytecode pattern matching**: Only checks for the `0xef0100` prefix; does not analyze delegate bytecode for malicious logic.
- **No USD pricing**: `tokenOutflowUsd` in `assessDelegatedCall` is only included in the reason string if the caller supplies it; the module does not fetch token prices.
- **No historical backfill**: Watcher only processes blocks from startup forward; it does not scan past blocks.
- **No cross-chain awareness**: Hardcoded to Ethereum mainnet executor addresses; BNB Chain / other chains would need separate configuration.
- **No automatic mitigation**: Alerts are emitted via `onAlert` callback and persisted to `data/eip7702-alerts.json`; no transaction blocking or reversal.

## Test Results

```
# tests 37
# suites 11
# pass 37
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

All tests pass including:
- Unit tests for `isDelegatedCode`, `parseDelegatedAddress`, `checkDelegation`
- `assessDelegationLevel` level rules (mass-delegation, executor, first-seen, medium)
- `DENYLISTED_CALLERS` / `isDenylistedCaller` case-insensitive matching
- `KNOWN_EXECUTORS` / `isKnownExecutor` case-insensitive matching
- `assessDelegatedCall` all four level branches
- Watcher integration: mass-delegation alert emission
- Watcher integration: no alerts for normal EOAs
- **Real-case fixture**: `assessDelegatedCall` returns CRITICAL for the 30 Nov 2026 pattern
- **Real-case fixture**: Watcher detects drain and saves CRITICAL `delegated-eoa` alert with correct fields
- Executor delegation → HIGH via `delegateIsExecutor`

## Files Modified

- `src/eip7702Alert.ts` - Full implementation (all exports preserved with same signatures)
- `test/eip7702Alert.test.ts` - Comprehensive test suite (mocked clients only)
- `REPORT-eip7702.md` - This report
## Patterns P2, P4, P5, P7 (added 1 Dec 2026, finisher pass)

The first version of this module only covered P1 (mass sweeper) and P3
(delegated EOA called by a third party). Drain cases do not all look the
same, so four more patterns were added. P6 stays out of scope (see below).

### Coverage table

| Pattern | Case | Detector | Level |
| --- | --- | --- | --- |
| P1 mass sweeper | CrimeEnjoyor cohort, May-Dec 2025, $12M+, 15,000+ wallets | count distinct EOAs per delegate per window | CRITICAL mass-delegation |
| P2 batch phishing | Inferno Drainer, 24 May 2025, $146,551; fake-Uniswap batch cases, Aug 2025 | type-4 tx authorizes a new delegate AND the receipt shows a token Transfer out of the EOA in the same tx | CRITICAL batch-phishing |
| P3 delegated EOA called | @cipherr_exe, 30 Nov 2026, 120.06 USDT, BNB Chain | tracked delegated EOA + Transfer log + caller from the tx | CRITICAL delegated-eoa |
| P4 unguarded executor | QNT reserve pool, 28 Apr 2026, 1,974.5 QNT | delegate bytecode contains the generic execute selector | HIGH executor-exposure; CRITICAL if a batch runs as the admin |
| P5 mass authorization | Binance, 29 Oct 2026, 50 authorizations, ~$2.5B ETH leg | authorizations grouped per EOA per tx; count far above 1 to a new delegate | CRITICAL mass-authorization |
| P7 future-deposit trap | CrimeEnjoyor, ~79,000 delegations to near-zero EOAs | delegate is a known sweeper; fires at detection time, balance recorded | HIGH delegation (zero balance noted in the reason) |
| P6 cross-chain replay | OAK, arXiv 2512.12174 | NOT BUILT. This module watches one chain (Ethereum mainnet). Logged as a follow-up in the README. | n/a |

### New exports

| Export | Description |
| --- | --- |
| `KNOWN_SWEEPERS`, `isKnownSweeper` | Verified sweeper contracts from incident reports (Binance Oct 2026 sweeper). Never guessed entries. |
| `assessMassAuthorization` | P5 level rules. Default threshold 5 authorizations for one EOA in one tx. |
| `assessBatchPhishing` | P2 level rules. CRITICAL only when the delegate is new AND the same tx moved tokens out. |
| `GENERIC_EXECUTE_SELECTOR`, `hasGenericExecuteSelector` | P4 heuristic: `execute(address,uint256,bytes)` selector (`b61d27f6`) present in delegate bytecode. |
| `assessExecutorExposure` | P4 level rules. HIGH for the shape, CRITICAL only when a batch actually ran as the admin. |
| `MASS_AUTH_THRESHOLD_DEFAULT` | 5. A normal smart-wallet upgrade carries exactly 1 authorization. |

`assessDelegationLevel` gained an optional `delegateIsKnownSweeper` flag
(HIGH, ordered below mass-delegation CRITICAL and above the generic
executor HIGH). `DENYLISTED_CALLERS` gained the Binance Oct 2026 operator
`0x7C8601d4645b93cea45F71e118A729332e6B5CA0`. Alert kinds gained
`batch-phishing`, `mass-authorization`, and `executor-exposure` (see
`src/types.ts`).

### Watcher cost

The new checks only run on type-4 transactions, which are rare: one
`getTransactionReceipt` call per type-4 tx with a new delegate (P2), one
`getBytecode` call per newly seen delegate (P4), one `getBalance` call
only when the delegate is a known sweeper (P7). All failures are caught
with `console.warn` and never stop the watcher or the audit pipeline.
The drain `getLogs` call still only runs when tracked EOAs exist.

### Two defects fixed in this pass

1. Caller-pair timing. The old code recorded (caller, EOA) pairs while
   processing a block, before the drain check for that same block, so a
   caller first seen in the same block as the outflow counted as
   "previously interacted" and the drain dropped from CRITICAL to HIGH.
   Pairs are now recorded after the drain check for each block, so only
   interactions from EARLIER blocks count. Regression test added (P3
   caller-pair timing): a non-denylisted first-time caller draining a
   tracked EOA is CRITICAL.
2. The batch-phishing and mass-authorization detectors need
   `getTransactionReceipt`, and P7 needs `getBalance`. Both are guarded
   (`typeof ... === 'function'`), so older mocked clients without them
   keep working.

### What P4 does NOT do

No deep ABI analysis. The selector check only proves the delegate CAN
run arbitrary calls, not that access control is missing. A legit smart
wallet also carries an execute entry point, which is why the alert is
HIGH (a shape worth a look) and not CRITICAL. CRITICAL is reserved for
an actual batch execution as the admin, which this build detects through
the P3 drain path when funds move. The QNT BatchExecutor address was not
published, so the P4 test fixture uses a synthetic delegate carrying the
generic-execute shape, and says so in the test comment.

### Test results after this pass

```
# tests 56
# suites 19
# pass 56
# fail 0
```

19 new tests: P5 unit (3) + denylist/sweeper unit (1) + P5 watcher (1),
P7 unit (1) + P7 watcher (1), P2 unit (3) + P2 watcher (1), P4 unit (2)
+ P4 watcher (1), P3 caller-pair timing watcher (1). Fixtures use the
real Binance addresses (Binance 14, sweeper, operator) and the real
30 Nov 2026 victim/attacker where published; synthetic EOAs stand in
where the source only published a truncated address, and the test
comments say so.

## Finisher fixes found on the live chain (1 Dec 2026)

Two defects only showed up against real mainnet data, not mocks.

1. Missing `authority` field. Live viem authorization entries carry NO
   `authority` field (only address, chainId, nonce, r, s, yParity), so the
   watcher threw `InvalidAddressError` and skipped every block containing
   a type-4 transaction. Fixed: the delegating EOA is now recovered from
   the authorization signature with viem `recoverAuthorizationAddress`,
   and each entry is guarded so one malformed authorization can never
   kill the whole block. Regression tests added with a real mainnet tuple
   (block 26533901; recovered authority
   0x8C16C6Fead6693776C20aFCb942EC35aF2461bf8, which differs from the tx
   sender, so the recovery step matters).
2. Drain value source and self-emitted logs. The drain check read the
   amount from `topics[3]`, which is wrong for a standard ERC-20 Transfer
   (amount is in `data`; only from/to are indexed), so genuine token
   outflows were missed while a non-standard 4-topic log emitted by the
   delegated EOA itself produced a false CRITICAL. Fixed: amount is read
   from `data`, falling back to `topics[3]` for non-standard tokens, and
   logs emitted by the EOA itself are skipped (delegated code runs in the
   EOA context, so its own logs carry address == eoa). Tests added for
   both shapes.
3. Store write race. Concurrent alert saves read-modify-wrote the same
   JSON file and silently dropped all but one alert during bursts. Fixed:
   `saveEip7702Alert` and `saveAudit` in `src/store.ts` are now serialized
   through a promise chain.
