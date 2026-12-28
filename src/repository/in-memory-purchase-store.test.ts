import { InMemoryPurchaseStore } from './in-memory-purchase-store.js';
import { runPurchaseStoreConformanceSuite } from './purchase-store-conformance.js';

runPurchaseStoreConformanceSuite(() => new InMemoryPurchaseStore());
