# Demo: 50 authorizations, one EOA, one transaction

This is the 60-second money shot. It replays the Binance October 2026
pattern (P5) on a local Anvil chain: a single type-4 transaction carries
50 sequential authorizations from one victim EOA to one freshly deployed
sweeper. The watcher flags it as a CRITICAL mass-authorization alert
within seconds, live on the dashboard.

## Run it

From the repo root:

```bash
bash demo/anvil-50-auth.sh
```

Requires Foundry (`anvil`, `cast`, `forge`), Node, and the repo dependencies installed once (`npm install`). Everything runs locally on port 8545 (Anvil)
and 3003 (dashboard). No real funds anywhere. The keys are Anvil's
public test keys (the well-known test mnemonic), never real keys.

## What you should see

1. A placeholder sweeper contract deploys, and one victim EOA signs 50
   authorizations (nonces 0 to 49) to it.
2. One type-4 transaction carries all 50 authorizations. The victim's
   on-chain code becomes `0xef0100` plus the sweeper address.
3. The watcher (started before the transaction, pointed at Anvil) picks
   up the block and emits one alert like this:

```json
{
  "id": "massauth:0x...:0x...",
  "level": "critical",
  "kind": "mass-authorization",
  "eoa": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "delegate": "0x...",
  "reason": "50 authorizations for one EOA in a single transaction to a newly seen delegate - mass-authorization pattern (Binance Oct 2026: 50 authorizations, sequential nonces, one sweeper)",
  "txHash": "0x...",
  "blockNumber": 2
}
```

The alert also appears in the dashboard's EIP-7702 feed without a
reload, because alerts travel over SSE.

## Notes

- The sweeper here is a placeholder (`demo/Sweeper.sol`, one generic
  `execute` function). The demo proves the AUTHORIZATION pattern, not
  the sweeper's internals: the watcher flags the burst, it never
  executes the delegate.
- P1 (mass delegation) does not fire here on purpose: all 50
  authorizations come from ONE EOA, so the distinct-EOA count is 1.
  The Binance pattern is P5, not P1.
- The watcher polls every 12 seconds, so the alert can take up to
  about 15 seconds to appear after the transaction. The script waits
  and retries the alert endpoint three times.
- Alert data lands in `data/` (gitignored) like any normal run.
- The script starts Anvil and the watcher with `setsid` and kills
  their whole process groups on exit, so no server is left holding
  port 3003 after the demo. It also pins `RPC_URL_FALLBACK` to the
  same Anvil URL: if Anvil dies, the watcher fails fast instead of
  silently falling back to mainnet.
