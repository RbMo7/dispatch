import { writeFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { chainIds, evm } from '../../src/chains/evm.js';
import { live } from './landed.js';

/**
 * Every chain against its public network, reads only: a transaction that has
 * just landed is found, its hash and expiry come out of its own bytes, one
 * that does not exist is `missing`, and balances read. `RECORD=1` keeps the
 * transactions as the fixtures the offline tests use.
 */
const RECORD = process.env.RECORD === '1';
const only = process.env.ONLY?.split(',');

describe.each(Object.entries(live).filter(([name]) => !only || only.includes(name)))(
  '%s',
  (name, at) => {
    const { chain } = at;
    const ask = (hash: string, payload: string | null = null, wantFinal = false) =>
      chain.look({ hash, payload, expires: null, note: null, wantFinal });

    it(
      'finds one that landed, and works its hash and expiry out from its bytes',
      { timeout: 90_000, retry: 2 },
      async () => {
        const landed = await at.find();
        expect(await ask(landed.hash, landed.payload ?? null)).toMatchObject({
          state: 'confirmed',
        });
        if (landed.payload) {
          expect(chain.hashOf!(landed.payload)).toBe(landed.hash);
          if (landed.expires) expect(chain.expiryOf!(landed.payload)).toEqual(landed.expires);
          // Solana's come from `blocks.test.ts`, one of each version.
          if (RECORD && name !== 'solana')
            writeFileSync(`test/fixtures/${name}.json`, `${JSON.stringify(landed, null, 2)}\n`);
        }
      },
    );

    it('says one that does not exist is missing', { timeout: 60_000, retry: 2 }, async () => {
      expect(await ask(at.nobody)).toMatchObject({ state: 'missing' });
    });

    it('reads the height and balances', { timeout: 60_000, retry: 2 }, async () => {
      expect(await chain.height()).toBeGreaterThan(0n);
      expect(await chain.balance(at.rich)).toBeGreaterThan(0n);
      if (at.token)
        expect(await chain.balance(at.token.holder, at.token.address)).toBeGreaterThanOrEqual(0n);
    });
  },
);

describe.runIf(!only || only.includes('evm'))('EVM chain ids', () => {
  const rpc: Partial<Record<keyof typeof chainIds, string>> = {
    ethereum: 'https://ethereum-rpc.publicnode.com',
    optimism: 'https://mainnet.optimism.io',
    cronos: 'https://cronos-evm-rpc.publicnode.com',
    bnb: 'https://bsc-dataseed.bnbchain.org',
    gnosis: 'https://rpc.gnosischain.com',
    unichain: 'https://mainnet.unichain.org',
    polygon: 'https://polygon-bor-rpc.publicnode.com',
    monad: 'https://rpc.monad.xyz',
    sonic: 'https://rpc.soniclabs.com',
    zksync: 'https://mainnet.era.zksync.io',
    worldchain: 'https://worldchain-mainnet.g.alchemy.com/public',
    hyperevm: 'https://rpc.hyperliquid.xyz/evm',
    mantle: 'https://rpc.mantle.xyz',
    base: 'https://mainnet.base.org',
    arbitrum: 'https://arb1.arbitrum.io/rpc',
    celo: 'https://forno.celo.org',
    avalanche: 'https://api.avax.network/ext/bc/C/rpc',
    linea: 'https://rpc.linea.build',
    berachain: 'https://rpc.berachain.com',
    scroll: 'https://rpc.scroll.io',
    sepolia: 'https://ethereum-sepolia-rpc.publicnode.com',
    baseSepolia: 'https://sepolia.base.org',
  };
  it.each(Object.entries(rpc))(
    '%s answers with its own id, and reads',
    { timeout: 60_000, retry: 2 },
    async (name, url) => {
      const id = chainIds[name as keyof typeof chainIds];
      const chain = evm({ id, rpc: url });
      const [actual, height, balance] = await Promise.all([
        chain.link.request<string>({ method: 'eth_chainId' }),
        chain.height(),
        chain.balance('0x0000000000000000000000000000000000000000'),
      ]);
      expect(Number(actual)).toBe(id);
      expect(height).toBeGreaterThan(0n);
      expect(balance).toBeGreaterThanOrEqual(0n);
    },
  );
});
