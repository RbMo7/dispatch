import { readFileSync } from 'node:fs';

import { createBackends } from './backends/index.js';
import { createEvmReader, createSolanaReader } from './chain-reader.js';
import { lookupKey, parseSignerConfig, type SignerConfig } from './config.js';
import { PaymentRecord } from './payment-record.js';
import { Purchases } from './purchases.js';
import { createSignerServer, type Keyring, type KeyringEntry } from './server.js';
import { SignedPayments } from './signed-payments.js';

type Env = Record<string, string | undefined>;

function readConfig(path: string): SignerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new Error(
      `SIGNER_CONFIG ${path} is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return parseSignerConfig(raw);
}

/**
 * Proves every configured address against the key its backend holds, so a
 * wrong keyRef fails here rather than as a signature the engine refuses.
 */
async function verifiedKeyring(config: SignerConfig, env: Env): Promise<Keyring> {
  const entries = [...config.values()];
  const backends = createBackends(
    entries.map((entry) => entry.backend),
    env,
  );

  const keyring = new Map<string, KeyringEntry>();
  const problems: string[] = [];
  for (const entry of entries) {
    const backend = backends.get(entry.backend);
    if (!backend) throw new Error(`backend ${entry.backend} was not built`);
    try {
      const derived = await backend.address(entry.curve, entry.keyRef);
      if (lookupKey(entry.curve, derived) === lookupKey(entry.curve, entry.address)) {
        keyring.set(lookupKey(entry.curve, entry.address), { entry, backend });
      } else {
        problems.push(`${entry.address}: expected ${entry.address}, derived ${derived}`);
      }
    } catch (cause) {
      problems.push(`${entry.address}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`these addresses don't match their keys:\n  ${problems.join('\n  ')}`);
  }
  return keyring;
}

/**
 * ADR-0070: what a key with `requireSignedPayments` needs besides its policy:
 * a file to remember what it signed, and its own view of its chain. The same
 * file holds what was bought: `allowSignedSellers` needs that rule too (ADR-0071).
 */
function signedListsFor(
  config: SignerConfig,
  env: Env,
): { signedPayments?: SignedPayments; purchases?: Purchases } {
  const curves = new Set(
    [...config.values()].filter((e) => e.policy?.requireSignedPayments).map((e) => e.curve),
  );
  if (curves.size === 0) return {};
  const need = (name: string, what: string): string => {
    const value = env[name];
    if (value === undefined || value === '') {
      throw new Error(`${name} is required by policy.requireSignedPayments: ${what}`);
    }
    return value;
  };
  const evmUrl = curves.has('secp256k1')
    ? need('SIGNER_BASE_RPC_URL', "a Base RPC URL, from another provider than the engine's")
    : undefined;
  const solanaUrl = curves.has('ed25519')
    ? need('SIGNER_SOLANA_RPC_URL', "a Solana RPC URL, from another provider than the engine's")
    : undefined;
  const record = new PaymentRecord(
    need('SIGNER_RECORD', 'the file where the Signer records every payment it signed for'),
  );
  return {
    signedPayments: new SignedPayments({
      record,
      evm: evmUrl === undefined ? undefined : createEvmReader(evmUrl),
      solana: solanaUrl === undefined ? undefined : createSolanaReader(solanaUrl),
      onError: (message) => console.error(message),
    }),
    purchases: new Purchases({ record }),
  };
}

/**
 * Everything the Signer does before it may listen: read and validate
 * SIGNER_CONFIG, build its backends, and prove every address. Throws,
 * naming what is wrong, instead of returning a server that could sign
 * with the wrong key.
 */
export async function buildSigner(env: Env, audit?: (line: string) => void) {
  const configPath = env.SIGNER_CONFIG;
  if (configPath === undefined || configPath === '') {
    throw new Error(
      'SIGNER_CONFIG is required: the path to the JSON file mapping addresses to keys',
    );
  }
  const config = readConfig(configPath);
  const keyring = await verifiedKeyring(config, env);
  return createSignerServer({
    keyring,
    authToken: env.SIGNER_AUTH_TOKEN ?? '',
    ...signedListsFor(config, env),
    ...(audit ? { audit } : {}),
  });
}
