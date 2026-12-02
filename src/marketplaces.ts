// Verified marketplace registry: when an NFT leaves or enters a locked
// wallet, the counterparty is labeled when it is a known marketplace,
// so a legit sale does not read like a theft. Addresses are verified
// against the project's own published constants (OpenSea seaport-js
// CROSS_CHAIN_SEAPORT_V1_5_ADDRESS / V1_6_ADDRESS), never from memory.
// Add a new marketplace by appending one line here with its verified
// contract address; the lookup stays a plain map, no RPC needed.
import { getAddress } from 'viem';

export interface Marketplace {
  name: string;
  address: string;
}

export const MARKETPLACES: Marketplace[] = [
  {
    name: 'OpenSea Seaport 1.6',
    address: '0x0000000000000068F116a894984e2DB1123eB395',
  },
  {
    name: 'OpenSea Seaport 1.5',
    address: '0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC',
  },
];

const BY_ADDRESS = new Map<string, Marketplace>(
  MARKETPLACES.map((m) => [getAddress(m.address).toLowerCase(), m]),
);

export function lookupMarketplace(address: string): Marketplace | undefined {
  try {
    return BY_ADDRESS.get(getAddress(address).toLowerCase());
  } catch {
    return undefined;
  }
}

export function isMarketplace(address: string): boolean {
  return lookupMarketplace(address) !== undefined;
}
