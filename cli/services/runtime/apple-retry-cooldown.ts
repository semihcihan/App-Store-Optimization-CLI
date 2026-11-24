import { getMetadataValue, setMetadataValue } from "../../db/metadata";
import { dispatchDbWrite } from "../../db/write-dispatch";
import { getDb, getDbPath } from "../../db/store";
import { getAppleRetryAfterMs } from "../../shared/aso-retry-delay";
import { logger } from "../../utils/logger";

export type AppleRetryCooldown = {
  statusCode: 429 | 503;
  retryAt: number;
};

const localCooldowns = new Map<string, AppleRetryCooldown>();

export class AppleRetryCooldownError extends Error {
  constructor(
    readonly statusCode: number,
    readonly retryAt: number,
    message = `Apple request deferred (HTTP ${statusCode}).`
  ) {
    super(`${message} Retry after ${new Date(retryAt).toISOString()}.`);
    this.name = "AppleRetryCooldownError";
  }
}

function readPersistedCooldown(
  scope: string,
  now: number
): AppleRetryCooldown | null {
  const value = getMetadataValue(`apple-retry-until:${scope}`);
  if (!value) return null;
  try {
    const cooldown = JSON.parse(value) as Partial<AppleRetryCooldown> | null;
    if (
      (cooldown?.statusCode === 429 || cooldown?.statusCode === 503) &&
      typeof cooldown.retryAt === "number" &&
      Number.isFinite(new Date(cooldown.retryAt).getTime()) &&
      cooldown.retryAt > now
    ) {
      return { statusCode: cooldown.statusCode, retryAt: cooldown.retryAt };
    }
  } catch {
    return null;
  }
  return null;
}

export function getAppleRetryCooldown(scope: string): AppleRetryCooldown | null {
  const key = `${getDbPath()}\0${scope}`;
  const now = Date.now();
  const cached = localCooldowns.get(key);
  const local = cached && cached.retryAt > now ? cached : null;
  if (cached && !local) localCooldowns.delete(key);

  try {
    const persisted = readPersistedCooldown(scope, now);
    return local && (!persisted || local.retryAt > persisted.retryAt) ? local : persisted;
  } catch (error) {
    if (local) return local;
    throw error;
  }
}

export async function recordAppleRetryAfter(
  scope: string,
  statusCode: number | undefined,
  headers: Record<string, unknown> | undefined
): Promise<AppleRetryCooldown | null> {
  if (statusCode !== 429 && statusCode !== 503) return null;
  const now = Date.now();
  const delayMs = getAppleRetryAfterMs(statusCode, headers, now);
  if (delayMs == null || delayMs === 0) return null;
  const cooldown: AppleRetryCooldown = { statusCode, retryAt: now + delayMs };
  const key = `${getDbPath()}\0${scope}`;
  const cached = localCooldowns.get(key);
  if (!cached || cached.retryAt < cooldown.retryAt) localCooldowns.set(key, cooldown);
  const active = getAppleRetryCooldown(scope) ?? cooldown;

  // Requests need the deadline even while the dashboard writer is still queued.
  void dispatchDbWrite("persistAppleRetryCooldown", [scope, active], persistAppleRetryCooldown).then(
    (persisted) => {
      const pending = localCooldowns.get(key);
      if (pending && persisted.retryAt >= pending.retryAt) localCooldowns.delete(key);
    },
    (error: unknown) => {
      if (active.retryAt > Date.now()) {
        logger.warn("Could not persist Apple Retry-After deadline.", {
          scope,
          code: (error as NodeJS.ErrnoException)?.code,
        });
      }
    }
  );
  return active;
}

export function persistAppleRetryCooldown(
  scope: string,
  cooldown: AppleRetryCooldown
): AppleRetryCooldown {
  return getDb().transaction(() => {
    const active = readPersistedCooldown(scope, Date.now());
    if (active && active.retryAt >= cooldown.retryAt) return active;
    setMetadataValue(`apple-retry-until:${scope}`, JSON.stringify(cooldown));
    return cooldown;
  }).immediate();
}
