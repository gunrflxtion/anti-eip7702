// NFT transfer detection for locked wallets: ERC-721 Transfer (same
// topic as ERC-20) plus ERC-1155 TransferSingle / TransferBatch.
// Topic hashes verified with cast keccak, never from memory.
// An NFT moving is a movement, so it alerts at level high with the
// ALERT label, like a token transfer. The counterparty is labeled
// when it is a verified marketplace (a sale), so it does not read
// like a theft.
import { getAddress } from 'viem';
import type { Eip7702Alert } from './types.js';
import { TRANSFER_TOPIC } from './watchlist.js';
import { lookupMarketplace } from './marketplaces.js';

// keccak("TransferSingle(address,address,address,uint256,uint256)")
export const TRANSFER_SINGLE_TOPIC =
  '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
// keccak("TransferBatch(address,address,address,uint256[],uint256[])")
export const TRANSFER_BATCH_TOPIC =
  '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb';

export interface NftTransfer {
  token: string;
  tokenId: bigint;
  from: string;
  to: string;
  amount: bigint;
  standard: 'erc721' | 'erc1155';
  txHash: string | null;
  blockNumber: number;
}

function topicToAddress(topic: string | undefined): string | null {
  if (!topic || topic.length < 42) return null;
  try {
    return getAddress(`0x${topic.slice(-40)}`);
  } catch {
    return null;
  }
}

function readWord(data: string | undefined, index: number): bigint {
  try {
    if (!data || data === '0x') return 0n;
    const hex = data.slice(2);
    const start = index * 64;
    const word = hex.slice(start, start + 64);
    if (word.length < 64) return 0n;
    return BigInt(`0x${word}`);
  } catch {
    return 0n;
  }
}

/** Parse one log into an NFT transfer, or null when it is not one.
 *  ERC-721: Transfer with a tokenId in topic[3]. ERC-1155 single:
 *  TransferSingle, data = (id, value). ERC-1155 batch: TransferBatch,
 *  data = (ids[], values[]) encoded as offsets; v1 takes the first
 *  id/value pair and the caller sees the rest in the tx link. */
export function parseNftTransferLog(log: any): NftTransfer | null {
  const topic0 = (log.topics?.[0] ?? '').toLowerCase();
  const token = log.address;
  if (!token) return null;
  const blockNumber = Number(log.blockNumber ?? 0);
  const txHash = log.transactionHash ?? null;
  if (topic0 === TRANSFER_TOPIC.toLowerCase()) {
    const from = topicToAddress(log.topics?.[1]);
    const to = topicToAddress(log.topics?.[2]);
    const tokenId = topicToAddress(log.topics?.[3]);
    if (!from || !to || !log.topics?.[3]) return null;
    let id: bigint;
    try {
      id = BigInt(log.topics[3]);
    } catch {
      return null;
    }
    void tokenId;
    return { token, tokenId: id, from, to, amount: 1n, standard: 'erc721', txHash, blockNumber };
  }
  if (topic0 === TRANSFER_SINGLE_TOPIC) {
    const from = topicToAddress(log.topics?.[2]);
    const to = topicToAddress(log.topics?.[3]);
    if (!from || !to) return null;
    return {
      token,
      tokenId: readWord(log.data, 0),
      from,
      to,
      amount: readWord(log.data, 1),
      standard: 'erc1155',
      txHash,
      blockNumber,
    };
  }
  if (topic0 === TRANSFER_BATCH_TOPIC) {
    const from = topicToAddress(log.topics?.[2]);
    const to = topicToAddress(log.topics?.[3]);
    if (!from || !to) return null;
    // data layout: offset_ids(32) offset_values(32) len_ids ids... len_values values...
    // First id sits at word 2 (after the two offsets and the length word
    // is at word 2); the first value is found by reading the values
    // offset. v1 only reports the first pair.
    const idsOffset = Number(readWord(log.data, 0)) / 32;
    const valuesOffset = Number(readWord(log.data, 1)) / 32;
    const firstId = readWord(log.data, idsOffset + 1);
    const firstValue = readWord(log.data, valuesOffset + 1);
    return {
      token,
      tokenId: firstId,
      from,
      to,
      amount: firstValue,
      standard: 'erc1155',
      txHash,
      blockNumber,
    };
  }
  return null;
}

/** One NFT alert for a locked wallet. `collection` is the token's
 *  name/symbol when the enricher resolved it, else the short address.
 *  Direction is from the wallet's side: in when it enters, out when
 *  it leaves. Marketplace counterparties are labeled in the reason. */
export function nftTransferToAlert(
  transfer: NftTransfer,
  wallet: string,
  collection?: string,
  chain?: import('./chains.js').ChainConfig,
): Eip7702Alert {
  const me = wallet.toLowerCase();
  const direction = transfer.to.toLowerCase() === me ? 'in' : 'out';
  const counterparty =
    direction === 'in' ? transfer.from : transfer.to;
  const market = lookupMarketplace(counterparty);
  const label =
    collection ??
    (transfer.token.length > 13
      ? `${transfer.token.slice(0, 6)}...${transfer.token.slice(-4)}`
      : transfer.token);
  const detail = `NFT #${transfer.tokenId.toString()} ${direction} · ${label}`;
  const reason =
    `NFT #${transfer.tokenId.toString()} (${transfer.standard}) ` +
    `${direction === 'in' ? 'entered' : 'left'} your locked wallet ${wallet}` +
    (market ? ` via ${market.name}` : ` (counterparty ${counterparty})`) +
    `. Collection ${label}, token ${transfer.token}.` +
    (direction === 'out' && !market
      ? ' If this was not you, check the transaction at once.'
      : '');
  return {
    id: `nft-transfer:${chain?.slug ?? 'unknown'}:${transfer.txHash ?? 'live'}:${wallet.toLowerCase()}:${transfer.token.toLowerCase()}:${transfer.tokenId.toString()}`,
    chain: chain?.slug,
    chainId: chain?.chainId,
    level: 'high',
    kind: 'nft-transfer',
    eoa: wallet,
    delegate: counterparty,
    reason,
    txHash: transfer.txHash,
    blockNumber: transfer.blockNumber,
    createdAt: new Date().toISOString(),
    detail,
  };
}
