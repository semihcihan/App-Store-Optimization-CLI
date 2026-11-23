import { AsyncLocalStorage } from "node:async_hooks";
import { keywordWriteRepository } from "../services/keywords/keyword-write-repository";
import type { persistAppleRetryCooldown } from "../services/runtime/apple-retry-cooldown";
import type { setMetadataValue } from "./metadata";

type DbWrites = typeof keywordWriteRepository & {
  persistAppleRetryCooldown: typeof persistAppleRetryCooldown;
  setMetadataValue: typeof setMetadataValue;
};
type DbWriteArgs<K extends keyof DbWrites> = Parameters<DbWrites[K]>;
type DbWriteResult<K extends keyof DbWrites> = ReturnType<DbWrites[K]>;
type DbWriteDispatcher = <K extends keyof DbWrites>(
  name: K,
  args: DbWriteArgs<K>
) => Promise<DbWriteResult<K>>;

const dispatcher = new AsyncLocalStorage<DbWriteDispatcher>();

export function withDbWriteDispatcher<T>(
  dispatch: DbWriteDispatcher,
  operation: () => T
): T {
  return dispatcher.run(dispatch, operation);
}

export async function dispatchDbWrite<K extends keyof DbWrites>(
  name: K,
  args: DbWriteArgs<K>,
  fallback: (...values: DbWriteArgs<K>) => DbWriteResult<K>
): Promise<DbWriteResult<K>> {
  const dispatch = dispatcher.getStore();
  return dispatch ? dispatch(name, args) : fallback(...args);
}

export function writeKeywordData<K extends keyof typeof keywordWriteRepository>(
  name: K,
  ...args: DbWriteArgs<K>
): Promise<DbWriteResult<K>> {
  const write = keywordWriteRepository[name] as (
    ...values: DbWriteArgs<K>
  ) => DbWriteResult<K>;
  return dispatchDbWrite(name, args, write.bind(keywordWriteRepository));
}
