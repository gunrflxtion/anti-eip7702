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
- **No per-address policy**: There is no way to mark one address as expected or safe. The only suppression is the global `KNOWN_GOOD_DELEGATES` allowlist (two verified vendor delegates, see the lane A section below). A user who deliberately delegates to an unusual contract will keep getting alerts for it. Per-address allow/deny rules are follow-up work, not hidden scope.
- **No automatic action on alerts**: Nothing is revoked, blocked, or re-delegated when an alert fires. The module only watches and alerts; any response is the operator's job. That is follow-up work, not a missing feature we forgot to mention.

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

### Coverage table (status after lane A + lane B fixes, 1 Dec 2026)

| Pattern | Case | Detector | Level | Status |
| --- | --- | --- | --- | --- |
| P1 mass sweeper | CrimeEnjoyor cohort, May-Dec 2025, $12M+, 15,000+ wallets | count distinct EOAs per delegate per sliding window | CRITICAL mass-delegation | Sliding window (lane A): only EOAs inside the window count, stale entries pruned. Allowlisted delegates never rise above LOW. |
| P2 batch phishing | Inferno Drainer, 24 May 2025, $146,551; fake-Uniswap batch cases, Aug 2025 | type-4 tx authorizes a new delegate AND the receipt shows a token Transfer out of the EOA in the same tx | CRITICAL batch-phishing | Amount read from log `data` first (lane A fix); a zero-amount log no longer fires. |
| P3 delegated EOA called | @cipherr_exe, 30 Nov 2026, 120.06 USDT, BNB Chain | tracked delegated EOA + Transfer log + caller from the tx | CRITICAL delegated-eoa | Amount from `data`, self-emitted logs skipped (finisher fix); caller-pair timing fixed so a first-time caller in the same block is CRITICAL. |
| P4 unguarded executor | QNT reserve pool, 28 Apr 2026, 1,974.5 QNT | delegate bytecode contains the generic execute selector | HIGH executor-exposure; CRITICAL if a batch runs as the admin | Heuristic only: the selector proves the delegate CAN run arbitrary calls, not that access control is missing. See "What P4 does NOT do" below. |
| P5 mass authorization | Binance, 29 Oct 2026, 50 authorizations, ~$2.5B ETH leg | authorizations grouped per EOA per tx; count far above 1 to a new delegate | CRITICAL mass-authorization | Threshold 5 per EOA per tx (a normal upgrade carries exactly 1). |
| P7 future-deposit trap | CrimeEnjoyor, ~79,000 delegations to near-zero EOAs | delegate is a known sweeper; fires at detection time, balance recorded | HIGH delegation (zero balance noted in the reason) | Fires at detection time, no outflow needed. |
| P6 cross-chain replay | OAK, arXiv 2512.12174 | NOT BUILT. This module watches one chain (Ethereum mainnet). Logged as a follow-up in the README. | n/a | Not covered. A chainId 0 authorization (valid on every chain) now bumps the alert one level (lane A) and says so in the reason, but that is a warning, not cross-chain detection. |

Live delivery (lane B): audits still arrive on `/api/events` with no event field; EIP-7702 alerts arrive as a named `eip7702-alert` SSE event, and the dashboard listens for it. If SSE drops, the dashboard polls `/api/eip7702-alerts` as well as `/api/audits`.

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

## Lane A fixes (1 Dec 2026, uncommitted working tree)

Six fixes landed in `src/eip7702Alert.ts`, with 13 new tests in
`test/eip7702Alert.test.ts`. No signature was broken: `assessDelegationLevel`
only gained two optional parameters (`chainAgnostic`, `delegateIsKnownGood`),
so the `server.ts` caller keeps working unchanged.

1. Sliding P1 window. `delegateStats` now keeps `eoaMap: Map<eoa, firstSeenBlock>`
   instead of a plain set. Every time a delegate is touched, EOAs whose first
   delegation fell before `windowStartBlock` are pruned, and when the map
   empties the delegate entry is dropped so `firstSeenBlock` resets. `massCount`
   counts only EOAs inside the window, `massId` stays per window, and
   `getDelegateStats` reports the in-window count (it uses the last block the
   watcher processed).
2. `firstSeenRecently` now means the delegate was first seen within
   `windowBlocks` of the current block (`blockNumber - firstSeenBlock <
   windowBlocks`). A delegate first seen 150 blocks ago no longer counts as
   new just because this process sees it again.
3. Amount from data first. A shared `readTransferAmount` helper reads
   `BigInt(log.data)` first and only falls back to `topics[3]` when data is
   empty, zero, or unparsable. Both the P2 batch-phishing check and the P3
   drain check use it, so standard ERC-20 Transfers (amount in data, only
   from/to indexed) are now caught, and a zero-amount log no longer fires.
4. chainId 0. `processBlock` reads `auth.chainId` (0 means valid on every
   chain) and passes `chainAgnostic` into `assessDelegationLevel`, which
   raises the level one step (medium to high, high to critical, critical
   stays) and appends "chain-agnostic authorization (chainId=0, valid on
   every chain)" to the reason.
5. Allowlist `KNOWN_GOOD_DELEGATES` with `isKnownGoodDelegate` (exported,
   case-insensitive, checksummed). A delegate on the list never rises above
   LOW, not even for mass delegation, a first sighting, or chainId 0. The
   watcher passes the flag through for single and mass alerts.
6. Tests. New suite "lane A fixes" covers: mass firing inside one window
   then dropping below threshold after the window slides; a delegate first
   seen 150 blocks ago dropping to MEDIUM; P2 CRITICAL for a standard
   Transfer with amount above zero and silence for amount zero; drain
   reading the amount from data when both sources are present and from
   topics[3] only when data is empty; chainId 0 bumping one level in the
   pure function and in the watcher; allowlisted delegates staying LOW at
   mass scale.

### Allowlist: admitted (verified both ways, 1 Dec 2026)

| Address | What it is | Public source | eth_getCode on mainnet (ethereum.publicnode.com) |
|---------|-----------|---------------|--------------------------------------------------|
| `0x7702cb554e6bFb442cb743A7dF23154544a7176C` | Base/Coinbase EIP7702Proxy | base/eip-7702-proxy release v1.0.0 lists it as the `EIP7702Proxy` deployment; Base blog "Securing EIP-7702 Upgrades" says the proxy is designed to serve as the EIP-7702 delegate for an EOA; Etherscan mainnet shows verified contract name `EIP7702Proxy` | 3,318 bytes of code, starts `0x60806040` |
| `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` | MetaMask EIP7702StatelessDeleGatorImpl | MetaMask/delegation-framework release v1.3.0 lists it as `EIP7702StatelessDeleGatorImpl`; the Feb 2025 diligence audit says an EOA sets `0xef0100 \|\| address` where the address refers to `EIP7702StatelessDeleGator` | 11,185 bytes of code, starts `0x60806040` |

### Allowlist: candidates rejected (not admitted, with reasons)

| Address | Why it looked plausible | Why it was rejected |
|---------|------------------------|---------------------|
| `0x00000110dcdedc9581cb5ecb8467282f2926534d` | Coinbase Smart Wallet implementation; code present on mainnet (17,694 bytes), Etherscan mainnet verified as `CoinbaseSmartWallet`, listed in coinbase/smart-wallet release v1.1.0 | Coinbase's own README warns: "Do not directly delegate to a Coinbase Smart Wallet implementation contract via EIP-7702. Delegating directly to an implementation can create a security vulnerability. Instead use the EIP7702Proxy pattern." Direct delegation to it is unsafe by the vendor's own guidance, so it must still raise alerts, not be suppressed. |
| `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | MetaMask DelegationManager; code present on mainnet (11,503 bytes), official v1.3.0 deployment address | It is the delegation enforcement singleton that DeleGators call. It is never an EIP-7702 delegate target; EOAs delegate to `EIP7702StatelessDeleGator` instead. |
| `0x48dBe696A4D990079e039489bA2053B36E8FFEC4` | MetaMask HybridDeleGatorImpl; code present on mainnet (20,203 bytes), official v1.3.0 deployment address | Proxy-based account implementation (UUPS). No public source shows it as an EIP-7702 delegate target; MetaMask's EIP-7702 path uses `EIP7702StatelessDeleGator`. |
| `0x56a9EdB16a0105eb5a4C54f4C062e2868844f3A7` | MetaMask MultiSigDeleGatorImpl; code present on mainnet (16,949 bytes), official v1.3.0 deployment address | Same reason as HybridDeleGatorImpl: proxy-based account implementation, not the EIP-7702 delegate target. |

### Verification (1 Dec 2026)

- `npx tsc --noEmit`: clean, no errors.
- `npx tsx --test test/eip7702Alert.test.ts`: 59 passed, 0 failed (13 new
  lane A tests, 46 pre-existing tests untouched and still passing).
- No commit or push made; changes are in the working tree only. `src/index.ts`
  and `src/server.ts` show as modified in `git status`, but those edits belong
  to the parallel lane, not this one.

## Anvil demo, 50 authorizations: end-to-end evidence (1 Dec 2026)

The script `demo/anvil-50-auth.sh` was tested end-to-end on the VM (Foundry 1.9.0,
Anvil chain 31337, watcher from this repo's code). Two runs completed fully:

Run 1 (08:37 WIB): sweeper 0xc7b465abd29bc76f0ab4f904e869e8e6792ec3df,
type-4 tx 0x85becb04586daca72da5d4f11f0c7d798efe380cd5293c46e6718932596f2cba,
status 1. CRITICAL mass-authorization alert recorded at 08:37:28Z.

Run 3 (08:40 WIB, after the script fix, with the SSE listener
attached during the demo): sweeper
0x07980CEbdF795Bc8A540cd30F6044cB4BEC0f8ba, victim
0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266, type-4 tx
0x050585ed7d40cb75306668a941acf95dab89b2805c434ed783dc2c9aefc894e7,
status 1. Victim code after the transaction:
0xef010007980cebdf795bc8a540cd30f6044cb4bec0f8ba. The alerts that appeared:

```json
{
  "id": "massauth:0x050585ed7d40cb75306668a941acf95dab89b2805c434ed783dc2c9aefc894e7:0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "level": "critical",
  "kind": "mass-authorization",
  "eoa": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "delegate": "0x07980CEbdF795Bc8A540cd30F6044cB4BEC0f8ba",
  "reason": "50 authorizations for one EOA in a single transaction to a newly seen delegate - mass-authorization pattern (Binance Oct 2026: 50 authorizations, sequential nonces, one sweeper)",
  "txHash": "0x050585ed7d40cb75306668a941acf95dab89b2805c434ed783dc2c9aefc894e7",
  "blockNumber": 2,
  "createdAt": "2026-12-01T08:40:01.374Z"
}
```

Live SSE evidence: during run 3, one curl client connected to
`/api/events` before the transaction was sent. That stream received TWO
`event: eip7702-alert` frames live, with no reload: a HIGH `delegation`
alert (08:40:01.189Z) then a CRITICAL `mass-authorization` alert
(08:40:01.374Z). So SSE alert broadcast is proven to work live,
not only stored in the API.

Lesson from run 2 (failed, 08:39 WIB): the first version of the script stopped
the server by killing only the `npx` process, but the child `node` process stayed alive
and held port 3003, so the next run hit the old server
pointing at the dead Anvil and fell back to mainnet
(drpc 429). The script was fixed: the server and Anvil run under
`setsid` and are stopped by process group, port 3003 is checked
before starting, and `RPC_URL_FALLBACK` is pinned to the same Anvil so
the watcher fails fast if Anvil dies, instead of silently watching mainnet.
Run 3 proves the fix: no processes left after the demo.

## Agents mode: allowlist notes (1 Dec 2026, Lane C)

Safe is NOT on the allowlist. No public source names a canonical Safe delegate singleton for EIP-7702, because the Safe path is a per-account Safe account (ERC-7579), not one shared delegate address. There is nothing to verify, so nothing was admitted.

Seed agent A uses Kernel and Calibur as its allowed delegates, and the 3-decision demo uses an alert for a delegation to Kernel v3.3, not to Safe.

Allowlist entries admitted for agents mode, all verified with eth_getCode on mainnet: Base EIP7702Proxy, MetaMask DeleGator, Calibur v1.1.0 and v1.0.0, Kernel v3.3. The Coinbase Smart Wallet implementation stays out: its own README forbids direct delegation to it, so it must still raise alerts.

Dashboard (Lane C): mode toggle "Engine only / Agents on" (default Engine only), "My Agents" panel only in agents mode, live updates over the SSE `agent-decision` event. The backend endpoints (`GET /api/agents`, `GET /api/agent-decisions`) belong to the parallel backend lane and were not present when this UI was written, so end-to-end verification of the agents panel is still open for the coordinator.
