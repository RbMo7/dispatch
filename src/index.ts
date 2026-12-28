import { networkId } from './api/network.js';
import { cachedSenders } from './api/senders.js';
import { setupReader } from './api/setup-routes.js';
import { buildApp } from './app.js';
import {
  loadAssetRegistry,
  loadChainRegistry,
  loadContractRegistry,
  senderConfigsFor,
  senderReadsFor,
  tokenReadersFor,
} from './chain-loaders.js';
import { config } from './config.js';
import { db, queryClient } from './db/client.js';
import { PostgresDispatchStore } from './repository/postgres-dispatch-store.js';
import { apiSetupChecks } from './setup/api-checks.js';
import { postgresReads } from './setup/postgres-reads.js';

const store = new PostgresDispatchStore(db);
const assets = await loadAssetRegistry(store);
const chainRegistry = await loadChainRegistry(assets);

// ADR-0060: Dispatches from before named Senders read as their chain's default Sender's.
for (const sender of chainRegistry.senders) {
  if (sender.isDefault && sender.address) {
    await store.assignUnassignedDispatches({ chain: sender.chain, address: sender.address });
  }
}

const senderConfigs = await senderConfigsFor(chainRegistry, assets);

const app = buildApp({
  store,
  chainRegistry,
  authToken: config.authToken,
  operatorToken: config.operatorToken,
  defaultRetryPolicy: config.defaultRetryPolicy,
  assets,
  contracts: await loadContractRegistry(store),
  readToken: tokenReadersFor(chainRegistry),
  listSenders: cachedSenders(senderConfigs, senderReadsFor(chainRegistry, store)),
  pingDatabase: () => queryClient`select 1`,
  networkIdOf: (chain) => {
    const sender = senderConfigs.find((config) => config.chain === chain);
    return sender && networkId(sender.network);
  },
  readSetup: setupReader({
    enabledChains: [...chainRegistry.handlers.keys()],
    listRecorded: () => store.listSetupChecks(),
    runApiChecks: apiSetupChecks(
      process.env,
      postgresReads(config.databaseUrl, config.rpcTimeoutMs),
    ),
    now: () => new Date(),
  }),
});

app.listen({ port: config.port, host: '0.0.0.0' }).catch((err: unknown) => {
  app.log.error(err);
  process.exit(1);
});
