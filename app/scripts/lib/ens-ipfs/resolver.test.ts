import { Interface } from '@ethersproject/abi';
import { Contract } from '@ethersproject/contracts';
import contentHash from '@ensdomains/content-hash';
import resolverAbi from './contracts/resolver';
import resolveEnsToIpfsContentId, { type EthProvider } from './resolver';

jest.mock('@ethersproject/providers', () => ({
  Web3Provider: jest.fn(),
}));

jest.mock('@ethersproject/contracts', () => ({
  Contract: jest.fn(),
}));

jest.mock('eth-ens-namehash', () => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention
  __esModule: true,
  default: {
    hash: jest.fn(() => `0x${'ab'.repeat(32)}`),
    normalize: jest.requireActual('eth-ens-namehash').normalize,
  },
}));

jest.mock('@ensdomains/content-hash', () => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention
  __esModule: true,
  default: {
    decode: jest.fn(),
    getCodec: jest.fn(),
    helpers: {
      cidV0ToV1Base32: jest.fn((cid: string) => `v1-${cid}`),
    },
  },
}));

const mockContract = Contract as jest.MockedClass<typeof Contract>;
const mockContentHash = contentHash as jest.Mocked<typeof contentHash>;
const mockCidV0ToV1Base32 = jest.mocked(contentHash.helpers.cidV0ToV1Base32);

const RESOLVER_ADDRESS = '0x1111111111111111111111111111111111111111';
const UNIVERSAL_RESOLVER_ADDRESS = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
const NAMEHASH = `0x${'ab'.repeat(32)}`;
const CCIP_READ_OVERRIDES = { ccipReadEnabled: true };
const resolverInterface = new Interface(resolverAbi);

function createProvider(netVersion: string): EthProvider {
  return {
    request: jest.fn().mockResolvedValue(netVersion),
  } as unknown as EthProvider;
}

function mockContracts({
  requireResolver,
  extended = false,
  supportsInterface = async () => false,
  contenthash,
  content,
  resolve,
}: {
  requireResolver?: jest.Mock;
  extended?: boolean;
  supportsInterface?: (interfaceId: string) => Promise<boolean>;
  contenthash?: jest.Mock;
  content?: jest.Mock;
  resolve?: jest.Mock;
}) {
  const universalResolverContract = {
    requireResolver:
      requireResolver ??
      jest.fn().mockResolvedValue({ resolver: RESOLVER_ADDRESS, extended }),
  };
  const resolverContract = {
    interface: resolverInterface,
    supportsInterface: jest.fn((interfaceId: string) =>
      supportsInterface(interfaceId),
    ),
    contenthash: contenthash ?? jest.fn().mockResolvedValue(undefined),
    content: content ?? jest.fn().mockResolvedValue(undefined),
  };
  const extendedResolverContract = {
    resolve: resolve ?? jest.fn().mockResolvedValue('0x'),
  };

  let callCount = 0;
  mockContract.mockImplementation(() => {
    callCount += 1;
    if (callCount === 1) {
      return universalResolverContract as never;
    }
    if (callCount === 2) {
      return resolverContract as never;
    }
    if (callCount === 3 && extended) {
      return extendedResolverContract as never;
    }
    throw new Error(`Unexpected Contract construction #${callCount}`);
  });

  return {
    universalResolverContract,
    resolverContract,
    extendedResolverContract,
  };
}

describe('resolveEnsToIpfsContentId', () => {
  beforeEach(() => {
    mockContract.mockReset();
    mockContentHash.decode.mockReset();
    mockContentHash.getCodec.mockReset();
    mockCidV0ToV1Base32.mockReset();
    mockCidV0ToV1Base32.mockImplementation((cid: string) => `v1-${cid}`);
  });

  it('throws when the chain has no known ENS Universal Resolver', async () => {
    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('999'),
        name: 'vitalik.eth',
      }),
    ).rejects.toThrow(
      'EnsIpfsResolver - no known ENS Universal Resolver for chainId "999"',
    );
  });

  it('throws when no resolver is registered for the name', async () => {
    mockContracts({
      requireResolver: jest.fn().mockRejectedValue(
        Object.assign(new Error('call revert exception'), {
          errorName: 'ResolverNotFound',
        }),
      ),
    });

    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('1'),
        name: 'vitalik.eth',
      }),
    ).rejects.toThrow(
      'EnsIpfsResolver - no resolver found for name "vitalik.eth"',
    );
  });

  it('rethrows other Universal Resolver errors', async () => {
    mockContracts({
      requireResolver: jest.fn().mockRejectedValue(new Error('network error')),
    });

    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('1'),
        name: 'vitalik.eth',
      }),
    ).rejects.toThrow('network error');
  });

  it('resolves contenthash through resolve() for ENSIP-10 resolvers', async () => {
    const rawContentHash = '0xe301';
    const { extendedResolverContract, resolverContract } = mockContracts({
      extended: true,
      resolve: jest
        .fn()
        .mockResolvedValue(
          resolverInterface.encodeFunctionResult('contenthash', [
            rawContentHash,
          ]),
        ),
    });
    mockContentHash.decode.mockReturnValue('QmOldCid');
    mockContentHash.getCodec.mockReturnValue('ipfs-ns');

    const result = await resolveEnsToIpfsContentId({
      provider: createProvider('1'),
      name: 'vitalik.eth',
    });

    expect(result).toStrictEqual({ type: 'ipfs-ns', hash: 'v1-QmOldCid' });
    expect(mockContentHash.decode).toHaveBeenCalledWith(rawContentHash);
    expect(extendedResolverContract.resolve).toHaveBeenCalledWith(
      '0x07766974616c696b0365746800',
      resolverInterface.encodeFunctionData('contenthash', [NAMEHASH]),
      CCIP_READ_OVERRIDES,
    );
    expect(resolverContract.supportsInterface).not.toHaveBeenCalled();
  });

  it('throws when an ENSIP-10 resolver returns an empty contenthash', async () => {
    mockContracts({
      extended: true,
      resolve: jest
        .fn()
        .mockResolvedValue(
          resolverInterface.encodeFunctionResult('contenthash', ['0x']),
        ),
    });

    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('1'),
        name: 'empty.eth',
      }),
    ).rejects.toThrow(
      'EnsIpfsResolver - no content ID found for name "empty.eth"',
    );
  });

  it('resolves EIP-1577 ipfs contenthash and converts cid to v1 base32', async () => {
    const rawContentHash = '0xipfsraw';
    const { universalResolverContract, resolverContract } = mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xbc1c58d1',
      contenthash: jest.fn().mockResolvedValue(rawContentHash),
    });
    mockContentHash.decode.mockReturnValue('QmOldCid');
    mockContentHash.getCodec.mockReturnValue('ipfs-ns');

    const result = await resolveEnsToIpfsContentId({
      provider: createProvider('1'),
      name: 'vitalik.eth',
    });

    expect(result).toStrictEqual({ type: 'ipfs-ns', hash: 'v1-QmOldCid' });
    expect(mockCidV0ToV1Base32).toHaveBeenCalledWith('QmOldCid');
    expect(mockContract.mock.calls[0][0]).toBe(UNIVERSAL_RESOLVER_ADDRESS);
    expect(universalResolverContract.requireResolver).toHaveBeenCalledWith(
      '0x07766974616c696b0365746800',
    );
    expect(resolverContract.contenthash).toHaveBeenCalledWith(
      NAMEHASH,
      CCIP_READ_OVERRIDES,
    );
  });

  it('looks up punycode hostnames by their Unicode name', async () => {
    const { universalResolverContract } = mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xbc1c58d1',
      contenthash: jest.fn().mockResolvedValue('0xipfsraw'),
    });
    mockContentHash.decode.mockReturnValue('QmOldCid');
    mockContentHash.getCodec.mockReturnValue('ipfs-ns');

    await resolveEnsToIpfsContentId({
      provider: createProvider('1'),
      name: 'xn--zrich-kva.eth',
    });

    // "zürich" is 7 bytes in UTF-8
    expect(universalResolverContract.requireResolver).toHaveBeenCalledWith(
      '0x077ac3bc726963680365746800',
    );
  });

  it('resolves EIP-1577 ipns contenthash with cid conversion', async () => {
    mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xbc1c58d1',
      contenthash: jest.fn().mockResolvedValue('0xipnsraw'),
    });
    mockContentHash.decode.mockReturnValue('k51Old');
    mockContentHash.getCodec.mockReturnValue('ipns-ns');

    const result = await resolveEnsToIpfsContentId({
      provider: createProvider('11155111'),
      name: 'docs.eth',
    });

    expect(result).toStrictEqual({ type: 'ipns-ns', hash: 'v1-k51Old' });
  });

  it('resolves EIP-1577 contenthash without cid conversion for other codecs', async () => {
    mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xbc1c58d1',
      contenthash: jest.fn().mockResolvedValue('0xother'),
    });
    mockContentHash.decode.mockReturnValue('onionhash');
    mockContentHash.getCodec.mockReturnValue('onion');

    const result = await resolveEnsToIpfsContentId({
      provider: createProvider('1'),
      name: 'onion.eth',
    });

    expect(result).toStrictEqual({ type: 'onion', hash: 'onionhash' });
    expect(mockCidV0ToV1Base32).not.toHaveBeenCalled();
  });

  it('resolves legacy swarm content()', async () => {
    mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xd8389dc5',
      content: jest
        .fn()
        .mockResolvedValue(
          '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        ),
    });

    const result = await resolveEnsToIpfsContentId({
      provider: createProvider('1'),
      name: 'swarm.eth',
    });

    expect(result).toStrictEqual({
      type: 'swarm-ns',
      hash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    });
  });

  it('throws when legacy content() is empty', async () => {
    mockContracts({
      supportsInterface: async (interfaceId) => interfaceId === '0xd8389dc5',
      content: jest.fn().mockResolvedValue('0x'),
    });

    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('1'),
        name: 'empty.eth',
      }),
    ).rejects.toThrow(
      'EnsIpfsResolver - no content ID found for name "empty.eth"',
    );
  });

  it('throws when the resolver supports neither contenthash nor content', async () => {
    mockContracts({
      supportsInterface: async () => false,
    });

    await expect(
      resolveEnsToIpfsContentId({
        provider: createProvider('1'),
        name: 'nonstandard.eth',
      }),
    ).rejects.toThrow(
      'EnsIpfsResolver - the resolver for name "nonstandard.eth" is not standard, it should either supports contenthash() or content()',
    );
  });
});
