import { test, describe } from 'node:test';
import assert from 'node:assert';
import { scoreAudit, scoreFromChecks } from '../src/scorer.js';
import type { AnalysisResult, CheckResult, SimResult } from '../src/types.js';

function makeAnalysis(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    address: '0x1234567890123456789012345678901234567890',
    name: 'Test Token',
    symbol: 'TEST',
    decimals: 18,
    owner: '0x1111111111111111111111111111111111111111',
    isProxy: false,
    canMint: false,
    canPause: false,
    canBlacklist: false,
    buyTaxPct: null,
    sellTaxPct: null,
    maxTxPct: null,
    checks: [],
    goplus: null,
    ...overrides,
  };
}

function makeCheck(id: string, status: CheckResult['status'], weight: number): CheckResult {
  return {
    id,
    label: id,
    status,
    detail: '',
    weight,
  };
}

describe('scorer', () => {
  test('clean token => SAFE low score', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'pass', 50),
        makeCheck('sell-tax', 'pass', 30),
        makeCheck('buy-tax', 'pass', 15),
        makeCheck('owner-mint', 'pass', 15),
        makeCheck('owner-blacklist', 'pass', 15),
        makeCheck('owner-pause', 'pass', 10),
        makeCheck('proxy', 'pass', 10),
        makeCheck('max-tx', 'pass', 10),
      ],
      goplus: {
        isHoneypot: false,
        buyTax: null,
        sellTax: null,
        cannotBuy: false,
        cannotSellAll: false,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: true,
      buyTaxPct: 0,
      sellTaxPct: 0,
      sellReverted: false,
      buyAmountOut: '1000',
      sellAmountOut: '1000',
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'SAFE');
    assert.ok(result.score < 40);
  });

  test('sell revert => HONEYPOT 100', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'pass', 50),
        makeCheck('sell-tax', 'pass', 30),
      ],
      goplus: {
        isHoneypot: false,
        buyTax: null,
        sellTax: null,
        cannotBuy: false,
        cannotSellAll: false,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: false,
      buyTaxPct: 0,
      sellTaxPct: null,
      sellReverted: true,
      buyAmountOut: '1000',
      sellAmountOut: null,
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'HONEYPOT');
    assert.strictEqual(result.score, 100);
  });

  test('high sell tax (>=90) => HONEYPOT 100', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'pass', 50),
        makeCheck('sell-tax', 'fail', 30),
      ],
      goplus: {
        isHoneypot: false,
        buyTax: null,
        sellTax: 95,
        cannotBuy: false,
        cannotSellAll: false,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: true,
      buyTaxPct: 0,
      sellTaxPct: 95,
      sellReverted: false,
      buyAmountOut: '1000',
      sellAmountOut: '50',
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'HONEYPOT');
    assert.strictEqual(result.score, 100);
  });

  test('several warns => RISKY', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'pass', 50),
        makeCheck('sell-tax', 'warn', 30), // 15 points
        makeCheck('buy-tax', 'warn', 15), // 7.5 -> 8 points
        makeCheck('owner-mint', 'warn', 15), // 7.5 -> 8 points
        makeCheck('owner-blacklist', 'warn', 15), // 7.5 -> 8 points
        makeCheck('owner-pause', 'warn', 10), // 5 points
        makeCheck('proxy', 'pass', 10),
        makeCheck('max-tx', 'pass', 10),
      ],
      goplus: {
        isHoneypot: false,
        buyTax: 12,
        sellTax: 12,
        cannotBuy: false,
        cannotSellAll: false,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: true,
      buyTaxPct: 12,
      sellTaxPct: 12,
      sellReverted: false,
      buyAmountOut: '1000',
      sellAmountOut: '880',
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'RISKY');
    assert.ok(result.score >= 40 && result.score < 70);
  });

  test('scoreFromChecks pure function', () => {
    const checks: CheckResult[] = [
      makeCheck('test-fail', 'fail', 30),
      makeCheck('test-warn', 'warn', 20),
      makeCheck('test-pass', 'pass', 10),
      makeCheck('test-unknown', 'unknown', 10),
    ];

    const result = scoreFromChecks(checks);
    // fail: 30, warn: 10 (half of 20 rounded) = 40
    assert.strictEqual(result.score, 40);
    assert.strictEqual(result.verdict, 'RISKY');
  });

  test('GoPlus cannotSellAll => HONEYPOT 100', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'fail', 50),
      ],
      goplus: {
        isHoneypot: false,
        buyTax: null,
        sellTax: null,
        cannotBuy: false,
        cannotSellAll: true,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: true,
      buyTaxPct: 0,
      sellTaxPct: 5,
      sellReverted: false,
      buyAmountOut: '1000',
      sellAmountOut: '950',
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'HONEYPOT');
    assert.strictEqual(result.score, 100);
  });

  test('GoPlus isHoneypot => HONEYPOT 100', () => {
    const analysis = makeAnalysis({
      checks: [
        makeCheck('goplus-honeypot', 'fail', 50),
      ],
      goplus: {
        isHoneypot: true,
        buyTax: null,
        sellTax: null,
        cannotBuy: false,
        cannotSellAll: false,
        ownerAddress: null,
        holderCount: null,
        raw: {},
      },
    });

    const sim: SimResult = {
      buyOk: true,
      sellOk: true,
      buyTaxPct: 0,
      sellTaxPct: 5,
      sellReverted: false,
      buyAmountOut: '1000',
      sellAmountOut: '950',
    };

    const result = scoreAudit(analysis, sim);
    assert.strictEqual(result.verdict, 'HONEYPOT');
    assert.strictEqual(result.score, 100);
  });
});