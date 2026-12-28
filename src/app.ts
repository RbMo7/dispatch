import { setTimeout as delay } from 'node:timers/promises';

import Fastify from 'fastify';

import { registerActivityRoutes } from './api/activity-routes.js';
import { type AssetRouteDeps, registerAssetRoutes } from './api/asset-routes.js';
import { registerContractRoutes } from './api/contract-routes.js';
import { type DispatchRouteDeps, registerDispatchRoutes } from './api/dispatch-routes.js';
import { registerFlagRuleRoutes } from './api/flag-rule-routes.js';
import { parseApiTokens } from './api/operator-auth.js';
import { type PurchaseRouteDeps, registerPurchaseRoutes } from './api/purchase-routes.js';
import { registerRejectedRoutes } from './api/rejected-routes.js';
import { registerSenderRoutes, type SenderRouteDeps } from './api/sender-routes.js';
import { registerSetupRoutes, type SetupRouteDeps } from './api/setup-routes.js';
import { registerTokenRoutes } from './api/token-routes.js';
import { ContractRegistry } from './contract-registry/contract-registry.js';
import { logger } from './logger.js';
import { webStatic } from './web-static.js';

export type AppDeps = Omit<DispatchRouteDeps, 'tokens' | 'assetDecimals' | 'known'> &
  Pick<AssetRouteDeps, 'assets' | 'readToken'> &
  Pick<SenderRouteDeps, 'listSenders'> &
  Pick<PurchaseRouteDeps, 'purchaseWaitMs'> &
  Pick<SetupRouteDeps, 'readSetup'> & {
    /** Operator-configured shared secret (ADR-0022). */
    authToken: string;
    /** ADR-0057: optional; unset turns the operator-only routes off. */
    operatorToken?: string | undefined;
    /**
     * ADR-0063: the contract registry. Without one, the app reads its own from
     * the store when it starts and after each change it makes.
     */
    contracts?: ContractRegistry;
    /** Rejects while the database does not answer, for `/ready`. */
    pingDatabase?: () => Promise<unknown>;
  };

const READY_TIMEOUT_MS = 2_000;

/** Throws, so the engine refuses to start, when AUTH_TOKEN is missing or published, or OPERATOR_TOKEN is empty or the same. */
export function buildApp({
  authToken,
  operatorToken,
  assets,
  readToken,
  contracts: given,
  pingDatabase = () => Promise.resolve(),
  ...deps
}: AppDeps) {
  const tokens = parseApiTokens(authToken, operatorToken);
  const app = Fastify({ loggerInstance: logger });
  const contracts = given ?? new ContractRegistry(() => deps.store.listKnownContracts());
  if (!given) app.addHook('onReady', () => contracts.refresh());

  app.get('/health', () => ({ status: 'ok' }));
  app.get('/ready', async (request, reply) => {
    try {
      await Promise.race([
        pingDatabase(),
        delay(READY_TIMEOUT_MS, undefined, { ref: false }).then(() => {
          throw new Error(`no answer within ${READY_TIMEOUT_MS} ms`);
        }),
      ]);
      return { status: 'ready' };
    } catch (cause) {
      request.log.error({ err: cause }, 'not ready: the database does not answer');
      return reply.code(503).send({ error: 'the database does not answer' });
    }
  });
  app.register(registerDispatchRoutes, {
    ...deps,
    tokens,
    assetDecimals: assets.decimalsOf,
    known: {
      assetAt: (chain, address) => assets.forChain(chain).byAddress(address),
      contractAt: contracts.at,
    },
  });
  app.register(registerPurchaseRoutes, {
    tokens,
    store: deps.store,
    chainRegistry: deps.chainRegistry,
    networkIdOf: deps.networkIdOf,
    purchaseWaitMs: deps.purchaseWaitMs,
  });
  app.register(registerSenderRoutes, { tokens, listSenders: deps.listSenders });
  app.register(registerSetupRoutes, { tokens, readSetup: deps.readSetup });
  app.register(registerActivityRoutes, { tokens, store: deps.store });
  app.register(registerRejectedRoutes, { tokens, store: deps.store });
  app.register(registerTokenRoutes, { tokens });
  app.register(registerFlagRuleRoutes, {
    tokens,
    store: deps.store,
    assetDecimals: assets.decimalsOf,
    senders: deps.chainRegistry,
  });
  app.register(registerAssetRoutes, { tokens, store: deps.store, assets, readToken });
  app.register(registerContractRoutes, {
    tokens,
    store: deps.store,
    contracts,
    enabledChains: [...deps.chainRegistry.handlers.keys()],
  });
  app.register(webStatic);

  return app;
}
