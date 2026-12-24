const universalResolverAbi = [
  'function requireResolver(bytes name) view returns (tuple(bytes name, uint256 offset, bytes32 node, address resolver, bool extended))',
  'error ResolverNotFound(bytes name)',
  'error ResolverNotContract(bytes name, address resolver)',
];

export default universalResolverAbi;
