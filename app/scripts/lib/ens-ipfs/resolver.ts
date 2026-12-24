import namehash from 'eth-ens-namehash';
import contentHash from '@ensdomains/content-hash';
import { Web3Provider } from '@ethersproject/providers';
import { Contract } from '@ethersproject/contracts';
import {
  bytesToHex,
  concatBytes,
  stringToBytes,
  type Hex,
} from '@metamask/byte-utils';
import type { NetworkController } from '@metamask/network-controller';
import extendedResolverAbi from './contracts/extended-resolver';
import resolverAbi from './contracts/resolver';
import universalResolverAbi from './contracts/universal-resolver';

// Allow ethers to follow CCIP-Read (ERC-3668) lookups for offchain resolvers
const CCIP_READ_OVERRIDES = { ccipReadEnabled: true };

/**
 * Provider used for ENS → IPFS resolution.
 *
 * Derived from NetworkController so it stays aligned with
 * `controller.provider` (from `getProviderAndBlockTracker().provider`).
 */
export type EthProvider = NonNullable<
  ReturnType<NetworkController['getProviderAndBlockTracker']>['provider']
>;

export default async function resolveEnsToIpfsContentId(
  {
    provider,
    name,
  }: {
    provider: EthProvider;
    name: string;
  },
  // TODO: Fix in https://github.com/MetaMask/metamask-extension/issues/31973
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const hash = namehash.hash(name);
  // Address bar hostnames are punycode, so encode the same Unicode name as `hash`
  const dnsEncodedName = dnsEncode(namehash.normalize(name));

  // lookup Universal Resolver
  const chainId = Number.parseInt(
    await provider.request({ method: 'net_version' }),
    10,
  );
  const universalResolverAddress = getUniversalResolverForChainId(chainId);
  if (!universalResolverAddress) {
    throw new Error(
      `EnsIpfsResolver - no known ENS Universal Resolver for chainId "${chainId}"`,
    );
  }
  const web3Provider = new Web3Provider(provider);
  const universalResolverContract = new Contract(
    universalResolverAddress,
    universalResolverAbi,
    web3Provider,
  );
  // lookup resolver
  const { resolver: resolverAddress, extended: isExtendedResolver } =
    await getResolver(universalResolverContract, dnsEncodedName, name);
  const resolverContract = new Contract(
    resolverAddress,
    resolverAbi,
    web3Provider,
  );

  // ENSIP-10 resolvers answer record lookups through resolve() and do not have
  // to advertise support for the individual record interfaces
  if (isExtendedResolver) {
    const extendedResolverContract = new Contract(
      resolverAddress,
      extendedResolverAbi,
      web3Provider,
    );
    const result = await extendedResolverContract.resolve(
      dnsEncodedName,
      resolverContract.interface.encodeFunctionData('contenthash', [hash]),
      CCIP_READ_OVERRIDES,
    );
    const [rawContentHash] = resolverContract.interface.decodeFunctionResult(
      'contenthash',
      result,
    );
    return decodeContentHash(rawContentHash, name);
  }

  const isEIP1577Compliant =
    await resolverContract.supportsInterface('0xbc1c58d1');
  const isLegacyResolver =
    await resolverContract.supportsInterface('0xd8389dc5');
  if (isEIP1577Compliant) {
    const rawContentHash = await resolverContract.contenthash(
      hash,
      CCIP_READ_OVERRIDES,
    );
    return decodeContentHash(rawContentHash, name);
  }
  if (isLegacyResolver) {
    // lookup content id
    const content = await resolverContract.content(hash);
    if (hexValueIsEmpty(content)) {
      throw new Error(
        `EnsIpfsResolver - no content ID found for name "${name}"`,
      );
    }
    return { type: 'swarm-ns', hash: content.slice(2) };
  }
  throw new Error(
    `EnsIpfsResolver - the resolver for name "${name}" is not standard, it should either supports contenthash() or content()`,
  );
}

/**
 * DNS-encodes a normalized name
 *
 * @param name - the normalized name
 * @returns the DNS-encoded name
 */
function dnsEncode(name: string): Hex {
  const labels = name.split('.').map(stringToBytes);
  return bytesToHex(
    concatBytes([
      ...labels.flatMap((label) => [Uint8Array.of(label.length), label]),
      Uint8Array.of(0),
    ]),
  );
}

/**
 * Looks up the resolver of a name through the ENS Universal Resolver
 *
 * @param universalResolverContract - the Universal Resolver contract
 * @param dnsEncodedName - the DNS-encoded name
 * @param name - the name
 * @returns the resolver address, and whether it is an ENSIP-10 resolver
 */
async function getResolver(
  universalResolverContract: Contract,
  dnsEncodedName: string,
  name: string,
): Promise<{ resolver: string; extended: boolean }> {
  try {
    return await universalResolverContract.requireResolver(dnsEncodedName);
  } catch (error) {
    if ((error as { errorName?: string }).errorName === 'ResolverNotFound') {
      throw new Error(`EnsIpfsResolver - no resolver found for name "${name}"`);
    }
    throw error;
  }
}

/**
 * Decodes an EIP-1577 contenthash record
 *
 * @param rawContentHash - the raw contenthash record
 * @param name - the name the record belongs to
 * @returns the content type and hash
 */
function decodeContentHash(
  rawContentHash: string,
  name: string,
): { type: string; hash: string } {
  if (hexValueIsEmpty(rawContentHash)) {
    throw new Error(`EnsIpfsResolver - no content ID found for name "${name}"`);
  }
  let decodedContentHash = contentHash.decode(rawContentHash);
  const type = contentHash.getCodec(rawContentHash);

  if (type === 'ipfs-ns' || type === 'ipns-ns') {
    decodedContentHash =
      contentHash.helpers.cidV0ToV1Base32(decodedContentHash);
  }

  return { type, hash: decodedContentHash };
}

// TODO: Fix in https://github.com/MetaMask/metamask-extension/issues/31973
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hexValueIsEmpty(value: any): boolean {
  return [
    undefined,
    null,
    '0x',
    '0x0',
    '0x0000000000000000000000000000000000000000000000000000000000000000',
  ].includes(value);
}

/**
 * Returns the ENS Universal Resolver address for the given chain ID
 *
 * @param chainId - the chain ID
 * @returns the Universal Resolver address if known, null otherwise
 */
function getUniversalResolverForChainId(chainId: number): string | null {
  switch (chainId) {
    case 1:
    case 11155111:
      // Mainnet and Sepolia, respectively, use the same address
      return '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
    default:
      return null;
  }
}
