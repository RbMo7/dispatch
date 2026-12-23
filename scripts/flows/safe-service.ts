/**
 * A stand-in for the hosted Safe Transaction Service, for a run against a
 * local fork of Base Sepolia, which the hosted one cannot see. It answers the
 * requests the engine and these scripts make, and nothing else. Owners,
 * thresholds, nonces, modules and executions are read from the chain; only
 * proposals, confirmations and delegates are kept here, in memory. It checks
 * no signature: the engine does that itself.
 *
 * It also holds the fork's base fee at a normal Base level. The fork's blocks
 * are almost empty, so left alone the fee sinks below what Base ever charges.
 *
 *   BASE_SEPOLIA_RPC_URL=http://127.0.0.1:8545 tsx scripts/flows/safe-service.ts
 */
import { createServer } from 'node:http';

import {
  type Address,
  createPublicClient,
  getAddress,
  type Hex,
  http,
  parseAbi,
  parseAbiItem,
  recoverAddress,
} from 'viem';

import { BASE_RPC_URL } from './config.js';

const PORT = Number(process.env.FLOWS_SAFE_SERVICE_PORT ?? 8504);
const client = createPublicClient({ transport: http(BASE_RPC_URL) });

const SAFE_ABI = parseAbi([
  'function nonce() view returns (uint256)',
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function VERSION() view returns (string)',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
]);
const EXECUTION_SUCCESS = parseAbiItem(
  'event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)',
);
const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
const NO_GUARD: Address = '0x0000000000000000000000000000000000000000';

type Proposal = {
  safe: Address;
  nonce: number;
  safeTxHash: Hex;
  fromBlock: bigint;
  confirmations: { owner: Address; signature: string; signatureType: 'EOA' }[];
};
const proposals = new Map<string, Proposal>();
const delegates: { safe: Address; delegate: Address; delegator: Address; label: string }[] = [];

async function describeSafe(address: Address) {
  const read = { address, abi: SAFE_ABI } as const;
  const [nonce, threshold, owners, version, [modules]] = await Promise.all([
    client.readContract({ ...read, functionName: 'nonce' }),
    client.readContract({ ...read, functionName: 'getThreshold' }),
    client.readContract({ ...read, functionName: 'getOwners' }),
    client.readContract({ ...read, functionName: 'VERSION' }),
    client.readContract({ ...read, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }),
  ]);
  return {
    address,
    nonce: String(nonce),
    threshold: Number(threshold),
    owners,
    modules,
    guard: NO_GUARD,
    version: `${version}+L2`,
  };
}

async function describeProposal(proposal: Proposal) {
  const [executed] = await client.getLogs({
    address: proposal.safe,
    event: EXECUTION_SUCCESS,
    args: { txHash: proposal.safeTxHash },
    fromBlock: proposal.fromBlock,
  });
  return {
    safeTxHash: proposal.safeTxHash,
    nonce: String(proposal.nonce),
    isExecuted: executed !== undefined,
    transactionHash: executed?.transactionHash ?? null,
    confirmations: proposal.confirmations,
  };
}

type Answer = { status: number; body?: unknown };
const page = (results: unknown[]): Answer => ({
  status: 200,
  body: { count: results.length, next: null, previous: null, results },
});

async function answer(method: string, url: URL, body: Record<string, string>): Promise<Answer> {
  const route = `${method} ${url.pathname}`;
  if (route === 'GET /api/v1/about/')
    return { status: 200, body: { name: 'Flows Safe service', version: '0' } };

  if (route === 'GET /api/v2/delegates/') {
    const wanted = (key: 'safe' | 'delegate', of: Address) =>
      (url.searchParams.get(key) ?? of).toLowerCase() === of.toLowerCase();
    return page(
      delegates
        .filter((d) => wanted('safe', d.safe) && wanted('delegate', d.delegate))
        .map((d) => ({ ...d, expiryDate: null })),
    );
  }
  if (route === 'POST /api/v2/delegates/') {
    delegates.push({
      safe: getAddress(body.safe!),
      delegate: getAddress(body.delegate!),
      delegator: getAddress(body.delegator!),
      label: body.label ?? '',
    });
    return { status: 201, body };
  }

  const safe = /^\/api\/v1\/safes\/(0x[0-9a-fA-F]{40})\/$/.exec(url.pathname)?.[1];
  if (safe && method === 'GET') return { status: 200, body: await describeSafe(getAddress(safe)) };

  const inSafe = /^\/api\/v2\/safes\/(0x[0-9a-fA-F]{40})\/multisig-transactions\/$/.exec(
    url.pathname,
  )?.[1];
  if (inSafe && method === 'POST') {
    const safeTxHash = body.contractTransactionHash as Hex;
    if (!proposals.has(safeTxHash))
      proposals.set(safeTxHash, {
        safe: getAddress(inSafe),
        nonce: Number(body.nonce),
        safeTxHash,
        fromBlock: await client.getBlockNumber(),
        confirmations: [],
      });
    return { status: 201 };
  }
  if (inSafe && method === 'GET') {
    const nonce = Number(url.searchParams.get('nonce'));
    const found = [...proposals.values()].filter(
      (p) => p.nonce === nonce && p.safe === getAddress(inSafe),
    );
    return page(await Promise.all(found.map(describeProposal)));
  }

  const [, hash, confirming] =
    /^\/api\/v[12]\/multisig-transactions\/(0x[0-9a-fA-F]{64})\/(confirmations\/)?$/.exec(
      url.pathname,
    ) ?? [];
  const proposal = hash ? proposals.get(hash) : undefined;
  if (proposal && method === 'GET' && !confirming)
    return { status: 200, body: await describeProposal(proposal) };
  if (proposal && method === 'POST' && confirming) {
    const signature = body.signature as Hex;
    const owner = await recoverAddress({ hash: proposal.safeTxHash, signature });
    if (!proposal.confirmations.some((c) => c.owner === owner))
      proposal.confirmations.push({ owner, signature, signatureType: 'EOA' });
    return { status: 201, body: { signature } };
  }
  return { status: 404, body: { detail: `nothing at ${route}` } };
}

const BASE_FEE_WEI = 6_000_000;
setInterval(() => {
  void fetch(BASE_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'anvil_setNextBlockBaseFeePerGas',
      params: [`0x${BASE_FEE_WEI.toString(16)}`],
    }),
  }).catch(() => {}); // the fork stopped, or this is not one
}, 1000);

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    const body = (text ? JSON.parse(text) : {}) as Record<string, string>;
    void answer(req.method ?? 'GET', new URL(req.url ?? '/', 'http://localhost'), body)
      .catch((cause: unknown): Answer => ({ status: 500, body: { detail: String(cause) } }))
      .then((reply) => {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
      });
  });
}).listen(PORT, '127.0.0.1', () =>
  console.log(`Safe service stand-in on http://127.0.0.1:${PORT}, reading ${BASE_RPC_URL}`),
);
