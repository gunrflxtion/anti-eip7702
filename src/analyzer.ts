import { createPublicClient, http, PublicClient, parseAbi, getAddress, encodeFunctionData } from 'viem';
import { mainnet } from 'viem/chains';
import type { AnalysisResult, CheckResult, GoPlusResult, CheckStatus } from './types.js';

const GOPLUS_API = process.env.GOPLUS_API ?? 'https://api.gopluslabs.io/api/v1';

const ERC20_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function owner() view returns (address)',
  'function maxTxAmount() view returns (uint256)',
  'function _maxTxAmount() view returns (uint256)',
  'function maxTransactionAmount() view returns (uint256)',
  'function maxTxPercent() view returns (uint256)',
  'function buyTax() view returns (uint256)',
  'function sellTax() view returns (uint256)',
  'function _buyTax() view returns (uint256)',
  'function _sellTax() view returns (uint256)',
]);

const EIP1967_IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const MINIMAL_PROXY_PREFIX = '0x363d3d373d3d3d363d73';

const SELECTORS = {
  mint: '0x40c10f19',
  pause: '0x8456cb59',
  blacklist: '0x5e1e5a01',
  setBlacklist: '0x5e1e5a01',
  addBlacklist: '0x8e71e0e3',
} as const;

async function safeRead<T>(client: PublicClient, address: `0x${string}`, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

async function readMetadata(client: PublicClient, address: `0x${string}`) {
  const calls = [
    { abi: ERC20_ABI, functionName: 'name' as const, args: [] },
    { abi: ERC20_ABI, functionName: 'symbol' as const, args: [] },
    { abi: ERC20_ABI, functionName: 'decimals' as const, args: [] },
  ] as const;

  const results = await Promise.all(
    calls.map((call) => safeRead(client, address, () => client.readContract({ address, ...call })))
  );

  return {
    name: results[0] as string | null,
    symbol: results[1] as string | null,
    decimals: results[2] as number | null,
  };
}

async function readOwner(client: PublicClient, address: `0x${string}`): Promise<string | null> {
  return safeRead(client, address, () => client.readContract({ address, abi: ERC20_ABI, functionName: 'owner', args: [] }));
}

async function readTotalSupply(client: PublicClient, address: `0x${string}`): Promise<bigint | null> {
  return safeRead(client, address, () => client.readContract({ address, abi: ERC20_ABI, functionName: 'totalSupply', args: [] }));
}

async function readMaxTx(client: PublicClient, address: `0x${string}`, totalSupply: bigint | null): Promise<number | null> {
  if (!totalSupply || totalSupply === 0n) return null;

  const getters = [
    'maxTxAmount',
    '_maxTxAmount',
    'maxTransactionAmount',
    'maxTxPercent',
  ] as const;

  for (const fn of getters) {
    const value = await safeRead(client, address, () =>
      client.readContract({ address, abi: ERC20_ABI, functionName: fn, args: [] })
    );
    if (value !== null && value !== undefined) {
      const maxTx = value as bigint;
      if (maxTx > 0n) {
        return Number((maxTx * 10000n) / totalSupply) / 100;
      }
    }
  }
  return null;
}

async function readTaxes(client: PublicClient, address: `0x${string}`) {
  const getters = [
    { buy: 'buyTax', sell: 'sellTax' },
    { buy: '_buyTax', sell: '_sellTax' },
  ] as const;

  for (const { buy, sell } of getters) {
    const [buyTax, sellTax] = await Promise.all([
      safeRead(client, address, () => client.readContract({ address, abi: ERC20_ABI, functionName: buy, args: [] })),
      safeRead(client, address, () => client.readContract({ address, abi: ERC20_ABI, functionName: sell, args: [] })),
    ]);

    if (buyTax !== null || sellTax !== null) {
      return {
        buyTaxPct: buyTax !== null ? Number(buyTax) / 100 : null,
        sellTaxPct: sellTax !== null ? Number(sellTax) / 100 : null,
      };
    }
  }
  return { buyTaxPct: null, sellTaxPct: null };
}

async function detectProxy(client: PublicClient, address: `0x${string}`): Promise<boolean> {
  const implSlot = await safeRead(client, address, () => client.getStorageAt({ address, slot: EIP1967_IMPLEMENTATION_SLOT }));
  if (implSlot && implSlot !== '0x0000000000000000000000000000000000000000000000000000000000000000') {
    return true;
  }

  const bytecode = await safeRead(client, address, () => client.getBytecode({ address }));
  if (bytecode && bytecode.startsWith(MINIMAL_PROXY_PREFIX)) {
    return true;
  }

  return false;
}

async function checkBytecodeCapabilities(client: PublicClient, address: `0x${string}`) {
  const bytecode = await safeRead(client, address, () => client.getBytecode({ address }));
  if (!bytecode) return { canMint: false, canPause: false, canBlacklist: false };

  const code = bytecode.toLowerCase();
  return {
    canMint: code.includes(SELECTORS.mint.slice(2).toLowerCase()),
    canPause: code.includes(SELECTORS.pause.slice(2).toLowerCase()),
    canBlacklist: code.includes(SELECTORS.blacklist.slice(2).toLowerCase()) || code.includes(SELECTORS.addBlacklist.slice(2).toLowerCase()),
  };
}

async function fetchGoPlus(address: `0x${string}`): Promise<GoPlusResult | null> {
  const url = `${GOPLUS_API}/token_security/1?contract_addresses=${address.toLowerCase()}`;

  // GoPlus values arrive as strings; an unparseable one (for example
  // sell_tax: "not-a-number") used to become NaN, and NaN then read as a
  // PASS in buildChecks (NaN is not null, and NaN >= 50 is false). A
  // value that cannot be parsed is unknown, never a pass.
  const finiteNumber = (value: unknown): number | null => {
    const n = typeof value === 'string' ? parseFloat(value) : Number(value);
    return Number.isFinite(n) ? n : null;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);

      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        return null;
      }

      const data = await res.json();
      const tokenData = data?.result?.[address.toLowerCase()];

      if (!tokenData) return null;

      const ownerPct = finiteNumber(tokenData.owner_percent);
      return {
        isHoneypot: tokenData.is_honeypot === '1' || tokenData.is_honeypot === true,
        buyTax: finiteNumber(tokenData.buy_tax),
        sellTax: finiteNumber(tokenData.sell_tax),
        cannotBuy: tokenData.cannot_buy === '1' || tokenData.cannot_buy === true,
        cannotSellAll: tokenData.cannot_sell_all === '1' || tokenData.cannot_sell_all === true,
        ownerAddress: tokenData.owner_address ? getAddress(tokenData.owner_address) : null,
        holderCount: finiteNumber(tokenData.holder_count),
        ownerPercent: ownerPct === null ? null : ownerPct * 100,
        raw: tokenData,
      };
    } catch {
      if (attempt === 2) return null;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  return null;
}

function buildChecks(
  analysis: Partial<AnalysisResult> & { maxTxPct: number | null },
  goplus: GoPlusResult | null
): CheckResult[] {
  const checks: CheckResult[] = [];

  // goplus-honeypot (weight 50)
  if (goplus) {
    const isHoneypot = goplus.isHoneypot === true || goplus.cannotSellAll === true;
    checks.push({
      id: 'goplus-honeypot',
      label: 'GoPlus Honeypot Detection',
      status: isHoneypot ? 'fail' : 'pass',
      detail: isHoneypot ? 'GoPlus flags this token as a honeypot or unsellable' : 'GoPlus does not flag as honeypot',
      weight: 50,
    });
  } else {
    checks.push({
      id: 'goplus-honeypot',
      label: 'GoPlus Honeypot Detection',
      status: 'unknown',
      detail: 'GoPlus API unavailable or no data',
      weight: 50,
    });
  }

  // sell-tax (weight 30)
  const sellTax = analysis.sellTaxPct ?? goplus?.sellTax ?? null;
  if (sellTax !== null) {
    let status: CheckStatus = 'pass';
    if (sellTax >= 50) status = 'fail';
    else if (sellTax >= 10) status = 'warn';
    checks.push({
      id: 'sell-tax',
      label: 'Sell Tax',
      status,
      detail: `Sell tax: ${sellTax}%`,
      weight: 30,
    });
  } else {
    checks.push({
      id: 'sell-tax',
      label: 'Sell Tax',
      status: 'unknown',
      detail: 'Sell tax unknown',
      weight: 30,
    });
  }

  // buy-tax (weight 15)
  const buyTax = analysis.buyTaxPct ?? goplus?.buyTax ?? null;
  if (buyTax !== null) {
    let status: CheckStatus = 'pass';
    if (buyTax >= 50) status = 'fail';
    else if (buyTax >= 10) status = 'warn';
    checks.push({
      id: 'buy-tax',
      label: 'Buy Tax',
      status,
      detail: `Buy tax: ${buyTax}%`,
      weight: 15,
    });
  } else {
    checks.push({
      id: 'buy-tax',
      label: 'Buy Tax',
      status: 'unknown',
      detail: 'Buy tax unknown',
      weight: 15,
    });
  }

  // owner-mint (weight 15)
  const ownerMintDetail = analysis.owner === '0x0000000000000000000000000000000000000000'
    ? 'Ownership renounced (zero address)'
    : analysis.canMint
      ? 'Owner can mint (heuristic: mint selector in bytecode)'
      : 'No mint capability detected';
  checks.push({
    id: 'owner-mint',
    label: 'Owner Mint Capability',
    status: analysis.owner === '0x0000000000000000000000000000000000000000' ? 'pass' : analysis.canMint ? 'warn' : 'pass',
    detail: ownerMintDetail,
    weight: 15,
  });

  // owner-blacklist (weight 15)
  checks.push({
    id: 'owner-blacklist',
    label: 'Owner Blacklist Capability',
    status: analysis.canBlacklist ? 'warn' : 'pass',
    detail: analysis.canBlacklist
      ? 'Blacklist capability found (heuristic: blacklist/addBlacklist/setBlacklist selector in bytecode)'
      : 'No blacklist capability detected',
    weight: 15,
  });

  // owner-pause (weight 10)
  checks.push({
    id: 'owner-pause',
    label: 'Owner Pause Capability',
    status: analysis.canPause ? 'warn' : 'pass',
    detail: analysis.canPause
      ? 'Pause capability found (heuristic: pause selector in bytecode)'
      : 'No pause capability detected',
    weight: 10,
  });

  // proxy (weight 10)
  checks.push({
    id: 'proxy',
    label: 'Upgradeable Proxy',
    status: analysis.isProxy ? 'warn' : 'pass',
    detail: analysis.isProxy ? 'Upgradeable proxy detected (EIP-1967 or minimal proxy)' : 'Not a proxy',
    weight: 10,
  });

  // max-tx (weight 10)
  if (analysis.maxTxPct !== null) {
    checks.push({
      id: 'max-tx',
      label: 'Max Transaction Limit',
      status: analysis.maxTxPct < 5 ? 'warn' : 'pass',
      detail: `Max tx: ${analysis.maxTxPct}% of total supply`,
      weight: 10,
    });
  } else {
    checks.push({
      id: 'max-tx',
      label: 'Max Transaction Limit',
      status: 'unknown',
      detail: 'Max tx limit unknown',
      weight: 10,
    });
  }

  // holder-concentration (weight 40): one owner holding almost everything,
  // or almost no holders at all, means no real market and easy dumping.
  // GoPlus reports owner_percent as a 0-1 fraction; holder_count as a string.
  const ownerPct = goplus?.ownerPercent ?? null;
  const holders = goplus?.holderCount ?? null;
  if (ownerPct !== null || holders !== null) {
    const extreme = (ownerPct !== null && ownerPct >= 90) || (holders !== null && holders <= 3);
    const concentrated = (ownerPct !== null && ownerPct >= 50) || (holders !== null && holders <= 10);
    checks.push({
      id: 'holder-concentration',
      label: 'Holder Concentration',
      status: extreme ? 'fail' : concentrated ? 'warn' : 'pass',
      detail: `Owner holds ${ownerPct !== null ? ownerPct.toFixed(1) + '%' : 'unknown'} of supply across ${holders !== null ? holders : 'unknown'} holders`,
      weight: 40,
    });
  } else {
    checks.push({
      id: 'holder-concentration',
      label: 'Holder Concentration',
      status: 'unknown',
      detail: 'Holder distribution unknown (GoPlus unavailable)',
      weight: 40,
    });
  }

  return checks;
}

export async function analyzeToken(client: PublicClient, address: `0x${string}`): Promise<AnalysisResult> {
  const checksumAddress = getAddress(address);

  const [metadata, owner, totalSupply, isProxy, bytecodeCaps, taxes, goplus] = await Promise.all([
    readMetadata(client, checksumAddress),
    readOwner(client, checksumAddress),
    readTotalSupply(client, checksumAddress),
    detectProxy(client, checksumAddress),
    checkBytecodeCapabilities(client, checksumAddress),
    readTaxes(client, checksumAddress),
    fetchGoPlus(checksumAddress),
  ]);

  const maxTxPct = await readMaxTx(client, checksumAddress, totalSupply);

  const analysis: Partial<AnalysisResult> & { maxTxPct: number | null } = {
    address: checksumAddress,
    name: metadata.name,
    symbol: metadata.symbol,
    decimals: metadata.decimals,
    owner,
    isProxy,
    canMint: bytecodeCaps.canMint,
    canPause: bytecodeCaps.canPause,
    canBlacklist: bytecodeCaps.canBlacklist,
    buyTaxPct: taxes.buyTaxPct,
    sellTaxPct: taxes.sellTaxPct,
    maxTxPct: maxTxPct ?? null,
    goplus,
  };

  const checks = buildChecks(analysis, goplus);

  return {
    address: checksumAddress,
    name: metadata.name,
    symbol: metadata.symbol,
    decimals: metadata.decimals,
    owner,
    isProxy,
    canMint: bytecodeCaps.canMint,
    canPause: bytecodeCaps.canPause,
    canBlacklist: bytecodeCaps.canBlacklist,
    buyTaxPct: taxes.buyTaxPct,
    sellTaxPct: taxes.sellTaxPct,
    maxTxPct,
    checks,
    goplus,
  };
}