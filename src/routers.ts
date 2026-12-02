// Named swap routers: the contracts a locked wallet calls when it
// swaps. Every address here was verified against a published source
// on 2 Dec 2026 (see the comments). The registry is only a label:
// the swap itself is detected generically from the wallet's own
// transfer legs, so ANY router, even one not listed here, is still
// detected and shown as "via 0x<short>". A name only makes the
// alert readable. New router versions appear constantly (OKX alone
// has dozens), so never treat this list as exhaustive.
import { getAddress } from 'viem';

// Uniswap Universal Router 2.1.2, per chain (Uniswap Developers
// "Supported Chains", read 2 Dec 2026). ZKsync has no address
// listed there, so it is absent from this map on purpose.
const UNISWAP_UNIVERSAL_ROUTER: Record<number, string> = {
  1: '0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85',
  10: '0xC09255D86DB563cBc11C2fCf4a0C512e160111B4',
  56: '0xDc264714F68d84CF29BC605589405E78bDBE7C9f',
  130: '0xD1b797D92d87B688193A2B976eFc8D577D204343',
  137: '0xDc264714F68d84CF29BC605589405E78bDBE7C9f',
  143: '0xa6CE4F10d83dBdDAc17E68e1837ca9cE6a1b596e',
  196: '0x1cd182C94fcF42277B80DBB9060F88024809E61E',
  480: '0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f',
  1868: '0x661E93cca42AfacB172121EF892830cA3b70F08d',
  4217: '0x182a927119D56008d921126764bF884221b10f59',
  4326: '0xAedd1CF4C14e833140A61E9C0d2b73a64795c823',
  4663: '0x204FAca1764B154221e35c0d20aBb3c525710498',
  5042: '0x8702463e73f74d0b6765aBceb314Ef07aCb92650',
  8453: '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40',
  42161: '0x2d01411773c8C24805306E89A41F7855C3c4Fe65',
  42220: '0xe2023F3FA515cF070e07fD9d51c1d236e07843f4',
  43114: '0x661E93cca42AfacB172121EF892830cA3b70F08d',
  57073: '0x661E93cca42AfacB172121EF892830cA3b70F08d',
  59144: '0xDc264714F68d84CF29BC605589405E78bDBE7C9f',
  99901: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45',
  7777777: '0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f',
};

// 1inch AggregationRouter V6: the same address on every chain
// (CREATE2). Verified on Arbiscan + 1inch docs, 2 Dec 2026.
const ONE_INCH_V6 = '0x111111125421cA6dc452d289314280a0f8842A65';

// ParaSwap (now Velora) AugustusSwapper. Verified via the
// Furucombo HParaSwapV5 constant + Arkham label, 2 Dec 2026.
const PARASWAP_AUGUSTUS = '0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57';

// OKX DEX routers: the official list from OKX docs + GitHub
// okxlabs/DEX-Router-EVM-V1, as collected in the Dune "OKX
// Aggregator" query, plus the Ethereum mainnet router and the
// Arbitrum/Optimism routers found on the block explorers.
const OKX_DEX_ROUTERS = new Set([
  // Stored lowercase: lookup lowercases the input first.

  '0x8feab81d36e7576107d5de0758c1b839be31b4f6',
  '0xd72f9af181a0eb1b8550a00124ecdb71bb758c89',
  '0x46eDEcEa0228f04Ab88dC34BE98314863bA40bE0',
  '0x1f5b43127414e36c31ecb5ff5567262997cd24d0',
  '0x3c4829196bfadff4394726b45159aeaac6fcd41c',
  '0x5994814f2c4040b863a0125a45de152a8c2a4dec',
  '0xab96dcfa7a7d669d9bf5918fab8641479973dd0a',
  '0x09f94b5fc68e227c323a6fbae3bd98c97fd8c849',
  '0xdfcb0cecc10e78f3f3749f3f3d3ee4047b2c9829',
  '0x7ae91b984da4795d9fd88419d051d0842f8d3677',
  '0x67d03631fe51b741c0c00c4e16eb662ac84381df',
  '0x472fc4f7fd3c9f06f0b8637c5505815ac80938ad',
  '0x6148d68ec192df0a7d36d97bdabbebb014c69938',
  '0x7c5bee2a8091c3ef39072f64f18fac913060aeaf',
  '0xe3dab8bf5187f9b4e8e89ff5414d7cf71e2c82e1',
  '0xc86fb5bf6bfde081fd627c639c05e70d23cf7717',
  '0xc1c76e784db8d68585fb608ce68fc5dcff14000e',
  '0x974d1cf6ffa4fce5a4d62955afc02f45aac29f35',
  '0xb193874f0c77948d2bcfec2efaf8bc65b4c2ca89',
  '0x6e2a35a7ad683cf634d91492d73bb7ff774c6919',
  '0x8f98a825ac89501afe33299ddb561829a24c0cc4',
  '0xa875Fb2204cE71679BE054d97f7fAFFeb6536D67',
  '0x77449Ff075C0A385796Da0762BCB46fd5cc884c6',
  '0x5cb43Bae4f36E2f9f858232B4Dce0dbE27bb85e3',
  '0x9736d9a45115E33411390EbD54e5A5C3A6E25aA6',
  '0x5E1f62Dac767b0491e3CE72469C217365D5B48cC',
  '0x368E01160C2244B0363a35B3fF0A971E44a89284',
  '0x7D0CcAa3Fac1e5A943c5168b6CEd828691b46B36',
  '0x6088d94C5a40CEcd3ae2D4e0710cA687b91c61d0',
  '0x5e2F47bD7D4B357fCfd0Bb224Eb665773B1B9801',
  '0x01D8EDB8eF96119d6Bada3F50463DeE6fe863B4C',
  '0xf332761c673b59B21fF6dfa8adA44d78c12dEF09',
  '0x6733Eb2E75B1625F1Fe5f18aD2cB2BaBDA510d19',
].map((a) => a.toLowerCase()));

// Bitget Wallet swap contracts (BSC). Verified on BscScan,
// 2 Dec 2026: Swap Router v2 + Swap Bridge.
const BITGET_SWAP_ROUTER_V2 = '0xD1ca1F4dBB645710f5D5a9917AA984a47524f49A';
const BITGET_SWAP_BRIDGE = '0x22cE84A7F86662b78E49C6ec9E51D60FddE7b70A';

/** Brand name for a router contract address, or null when the
 *  address is not in the registry. Matching is case-insensitive.
 *  Unknown routers are still detected generically (the swap is
 *  inferred from the wallet's transfers); only the name is missing. */
export function lookupRouter(address: string, chainId?: number): string | null {
  let checksummed: string;
  try {
    checksummed = getAddress(address);
  } catch {
    return null;
  }
  const lower = checksummed.toLowerCase();
  if (chainId !== undefined) {
    const uni = UNISWAP_UNIVERSAL_ROUTER[chainId];
    if (uni && uni.toLowerCase() === lower) return 'Uniswap';
  }
  if (lower === ONE_INCH_V6.toLowerCase()) return '1inch';
  if (lower === PARASWAP_AUGUSTUS.toLowerCase()) return 'ParaSwap';
  if (OKX_DEX_ROUTERS.has(lower)) return 'OKX DEX';
  if (lower === BITGET_SWAP_ROUTER_V2.toLowerCase()) return 'Bitget Swap';
  if (lower === BITGET_SWAP_BRIDGE.toLowerCase()) return 'Bitget Swap';
  return null;
}

/** Short form for an unknown router: "0xD1ca...f49A". */
export function shortRouter(address: string): string {
  return address.length > 13 ? `${address.slice(0, 6)}...${address.slice(-4)}` : address;
}
