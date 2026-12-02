import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseNftTransferLog,
  nftTransferToAlert,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_BATCH_TOPIC,
} from '../src/nftAlert.js';
import { TRANSFER_TOPIC } from '../src/watchlist.js';

const WALLET = '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09';
const OTHER = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x2222222222222222222222222222222222222222';

function padded(address: string): string {
  return `0x${address.slice(2).padStart(64, '0')}`;
}

function word(value: bigint): string {
  return value.toString(16).padStart(64, '0');
}

describe('NFT transfer parsing', () => {
  test('ERC-721 Transfer with tokenId in topic[3] parses', () => {
    const log = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(OTHER), padded('0x000000000000000000000000000000000000007b')],
      data: '0x',
      blockNumber: 5,
      transactionHash: '0xabc',
    };
    const out = parseNftTransferLog(log);
    assert.ok(out);
    assert.strictEqual(out.standard, 'erc721');
    assert.strictEqual(out.tokenId, 123n);
    assert.strictEqual(out.from, WALLET);
    assert.strictEqual(out.to, OTHER);
    assert.strictEqual(out.amount, 1n);
  });

  test('plain ERC-20 Transfer (no topic[3]) is not an NFT', () => {
    const log = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(OTHER)],
      data: `0x${word(500n)}`,
      blockNumber: 5,
      transactionHash: '0xabc',
    };
    assert.strictEqual(parseNftTransferLog(log), null);
  });

  test('ERC-1155 TransferSingle parses id + value from data', () => {
    const log = {
      address: TOKEN,
      topics: [TRANSFER_SINGLE_TOPIC, padded(OTHER), padded(WALLET), padded(OTHER)],
      data: `0x${word(7n)}${word(3n)}`,
      blockNumber: 6,
      transactionHash: '0xdef',
    };
    const out = parseNftTransferLog(log);
    assert.ok(out);
    assert.strictEqual(out.standard, 'erc1155');
    assert.strictEqual(out.tokenId, 7n);
    assert.strictEqual(out.amount, 3n);
    assert.strictEqual(out.to, OTHER);
  });

  test('ERC-1155 TransferBatch parses the first id/value pair', () => {
    // data: offset_ids=0x40, offset_values=0x80 (ids section is
    // len + 1 elem = 64 bytes, so values start at byte 128),
    // len_ids=1, id=9, len_values=1, value=2.
    const data =
      '0x' +
      word(0x40n) +
      word(0x80n) +
      word(1n) +
      word(9n) +
      word(1n) +
      word(2n);
    const log = {
      address: TOKEN,
      topics: [TRANSFER_BATCH_TOPIC, padded(OTHER), padded(OTHER), padded(WALLET)],
      data,
      blockNumber: 7,
      transactionHash: '0x123',
    };
    const out = parseNftTransferLog(log);
    assert.ok(out);
    assert.strictEqual(out.standard, 'erc1155');
    assert.strictEqual(out.tokenId, 9n);
    assert.strictEqual(out.amount, 2n);
  });

  test('unrelated topics return null', () => {
    assert.strictEqual(
      parseNftTransferLog({ address: TOKEN, topics: ['0x' + '00'.repeat(32)], data: '0x' }),
      null,
    );
  });
});

describe('nftTransferToAlert', () => {
  test('NFT in alerts high with the ALERT detail', () => {
    const transfer = {
      token: TOKEN,
      tokenId: 123n,
      from: OTHER,
      to: WALLET,
      amount: 1n,
      standard: 'erc721' as const,
      txHash: '0xabc',
      blockNumber: 5,
    };
    const alert = nftTransferToAlert(transfer, WALLET, 'Collection X');
    assert.strictEqual(alert.kind, 'nft-transfer');
    assert.strictEqual(alert.level, 'high');
    assert.strictEqual(alert.detail, 'NFT #123 in · Collection X');
    assert.strictEqual(alert.eoa, WALLET);
  });

  test('NFT out via a marketplace names it in the reason', () => {
    const transfer = {
      token: TOKEN,
      tokenId: 1n,
      from: WALLET,
      to: '0x0000000000000068F116a894984e2DB1123eB395',
      amount: 1n,
      standard: 'erc721' as const,
      txHash: '0xabc',
      blockNumber: 5,
    };
    const alert = nftTransferToAlert(transfer, WALLET);
    assert.ok(alert.reason.includes('OpenSea Seaport 1.6'));
    assert.strictEqual(alert.detail, 'NFT #1 out · 0x2222...2222');
  });
});
