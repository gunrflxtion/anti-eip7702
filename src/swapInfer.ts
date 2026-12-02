// Swap inference: free RPC tiers cannot query pool Swap events by
// address (publicnode rejects address-less eth_getLogs, drpc caps
// ranges), so a swap is inferred from the wallet's OWN transfers in
// one transaction: token A leaves the locked wallet and token B enters
// it in the same tx. That is a swap (or a two-legged move through a
// router); it is never presented as a confirmed on-chain Swap event.
// The async enricher later attaches the pool/dex when the receipt
// carries a real Swap log.
export interface TransferLeg {
  token: string;
  from: string;
  to: string;
  amount: bigint;
  txHash: string;
  blockNumber: number;
}

export interface InferredSwap {
  wallet: string;
  tokenOut: string;
  tokenIn: string;
  amountOut: bigint;
  amountIn: bigint;
  txHash: string;
  blockNumber: number;
  /** Chain slug, for example "base". Set by the watcher that
   *  inferred the swap; the enricher needs it to resolve the
   *  per-chain Uniswap router address. */
  chain?: string;
  chainId?: number;
}

export function inferSwapFromTransfers(
  wallet: string,
  legs: TransferLeg[],
  chain?: import('./chains.js').ChainConfig,
): InferredSwap | null {
  const me = wallet.toLowerCase();
  // Group by tx: only legs of the same transaction can be one swap.
  const byTx = new Map<string, TransferLeg[]>();
  for (const leg of legs) {
    const list = byTx.get(leg.txHash) ?? [];
    list.push(leg);
    byTx.set(leg.txHash, list);
  }
  for (const [txHash, txLegs] of byTx) {
    const out = txLegs.find(
      (l) => l.from.toLowerCase() === me && l.to.toLowerCase() !== me,
    );
    const inn = txLegs.find(
      (l) => l.to.toLowerCase() === me && l.from.toLowerCase() !== me,
    );
    if (!out || !inn) continue;
    if (out.token.toLowerCase() === inn.token.toLowerCase()) continue;
    return {
      wallet,
      tokenOut: out.token,
      tokenIn: inn.token,
      amountOut: out.amount,
      amountIn: inn.amount,
      txHash,
      blockNumber: out.blockNumber,
      chain: chain?.slug,
      chainId: chain?.chainId,
    };
  }
  return null;
}
