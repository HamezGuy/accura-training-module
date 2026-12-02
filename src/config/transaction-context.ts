import { AsyncLocalStorage } from 'node:async_hooks';

/** Marks work that runs inside database.transaction(). It has no other dependency, so the remote authority transport
 * can ask without loading the pool. */
const openTransactions = new AsyncLocalStorage<true>();

export function runInDatabaseTransaction<T>(work: () => Promise<T>): Promise<T> {
  return openTransactions.run(true, work);
}

/** True while the caller runs inside a database transaction: a remote call made now holds a pooled connection and any
 * row locks taken so far, so the authority transport bounds it more tightly (PLAN-26 T-08). */
export function inDatabaseTransaction(): boolean {
  return openTransactions.getStore() === true;
}
