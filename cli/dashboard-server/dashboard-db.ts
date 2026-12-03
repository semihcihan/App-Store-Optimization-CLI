import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { getDbPath } from "../db/store";
import { ASO_ENV } from "../shared/aso-env";
import { withDbWriteDispatcher } from "../db/write-dispatch";
import { isDashboardDbBusyError } from "../domain/errors/dashboard-errors";
import type { AppTarget } from "./app-target";
import { keywordForWrite, scopedKeywordWrites, type AppKeywordTargets, type KeywordTargets, type KeywordWriteItem } from "./keyword-targets";
import type {
  DashboardDbArgs,
  DashboardDbRequest,
  DashboardDbResponse,
  DashboardDbResult,
  DashboardDbTaskName,
} from "./dashboard-db-tasks";

const MAX_PENDING_PER_LANE = 32;
const RESERVED_FOREGROUND_SLOTS = 8;
const RECOVERY_RETRY_DELAY_MS = 100;
const workerPath = join(__dirname, "dashboard-db-worker.js");

type PendingTask = {
  request: DashboardDbRequest;
  resolve: (result: DashboardDbResult<DashboardDbTaskName>) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  background: boolean;
  onAbort?: () => void;
};

// A refresh scan, an interactive read and a write waiting on another process
// each get a connection. SQLite WAL lets the reads proceed during that wait.
class DashboardDbLane {
  private worker?: Worker;
  private active?: PendingTask;
  private readonly queue: PendingTask[] = [];
  private readonly waitingForCapacity: PendingTask[] = [];

  constructor(private readonly readOnly: boolean) {}

  enqueue(task: PendingTask): void {
    if (task.signal?.aborted) {
      task.reject(task.signal.reason);
      return;
    }
    const hasCapacity = this.hasCapacity(task);
    const { name } = task.request;
    if (
      !hasCapacity &&
      name !== "persistPendingEnrichmentFailures" &&
      name !== "persistAppleRetryCooldown"
    ) {
      task.reject(
        Object.assign(new Error("Dashboard database queue is full."), {
          code: "DASHBOARD_DB_BUSY",
        })
      );
      return;
    }
    if (task.signal) {
      task.onAbort = () => {
        const pending = this.queue.includes(task) ? this.queue : this.waitingForCapacity;
        const index = pending.indexOf(task);
        if (index >= 0) {
          pending.splice(index, 1);
          this.admitWaitingTasks();
          task.reject(task.signal?.reason);
        }
      };
      task.signal.addEventListener("abort", task.onAbort, { once: true });
    }
    if (hasCapacity) this.insert(task);
    else this.waitingForCapacity.push(task);
    void this.dispatch();
  }

  private hasCapacity(task: PendingTask): boolean {
    const limit = MAX_PENDING_PER_LANE - (task.background ? RESERVED_FOREGROUND_SLOTS : 0);
    return this.queue.length < limit;
  }

  private insert(task: PendingTask): void {
    const backgroundIndex = task.background
      ? -1
      : this.queue.findIndex((pending) => pending.background);
    if (backgroundIndex < 0) this.queue.push(task);
    else this.queue.splice(backgroundIndex, 0, task);
  }

  private admitWaitingTasks(): void {
    while (this.waitingForCapacity.length > 0 && this.hasCapacity(this.waitingForCapacity[0])) {
      this.insert(this.waitingForCapacity.shift()!);
    }
  }

  private async dispatch(): Promise<void> {
    if (this.active) return;
    const task = this.queue.shift();
    if (!task) {
      this.worker?.unref();
      return;
    }

    this.active = task;
    this.admitWaitingTasks();
    if (task.onAbort) task.signal?.removeEventListener("abort", task.onAbort);
    try {
      if (this.readOnly) await initializeDashboardDatabase();
      if (task.signal?.aborted) throw task.signal.reason;
      const worker = this.worker ?? this.startWorker();
      worker.ref();
      worker.postMessage(task.request);
    } catch (error) {
      this.finish({
        ok: false,
        message: String(error),
        code: (error as NodeJS.ErrnoException)?.code,
      });
    }
  }

  private startWorker(): Worker {
    const worker = new Worker(workerPath, {
      workerData: { readonly: this.readOnly },
      env: {
        ...(process.env.NODE_PATH && { NODE_PATH: process.env.NODE_PATH }),
        ASO_DB_PATH: getDbPath(),
        ASO_KEYWORD_ORDER_TTL_HOURS: String(ASO_ENV.keywordOrderTtlHours),
        ASO_POPULARITY_CACHE_TTL_HOURS: String(ASO_ENV.popularityCacheTtlHours),
        ASO_APP_CACHE_TTL_HOURS: String(ASO_ENV.appCacheTtlHours),
      },
    });
    this.worker = worker;
    let exitError: Error | undefined;
    worker.on("message", (response: DashboardDbResponse) =>
      this.finish(response)
    );
    worker.on("error", (error) => {
      exitError = error;
    });
    worker.on("exit", (code) => {
      this.worker = undefined;
      // A write may have committed before an exit. Only dispatch queued tasks.
      this.finish({
        ok: false,
        message: exitError?.message ?? `Database worker exited (${code}).`,
      });
    });
    return worker;
  }

  private finish(response: DashboardDbResponse): void {
    const task = this.active;
    this.active = undefined;
    if (task) {
      const { request } = task;
      const retryBusyWrite =
        request.name === "persistPendingEnrichmentFailures" ||
        (request.name === "persistAppleRetryCooldown" &&
          request.args[1].retryAt > Date.now());
      if (response.ok) task.resolve(response.result);
      else if (retryBusyWrite && isDashboardDbBusyError(response)) {
        // Requeue after the lock wait so other writes get a turn.
        setTimeout(() => this.enqueue(task), RECOVERY_RETRY_DELAY_MS);
      } else {
        task.reject(Object.assign(new Error(response.message), { code: response.code }));
      }
    }
    void this.dispatch();
  }
}

const interactiveReads = new DashboardDbLane(true);
const refreshReads = new DashboardDbLane(true);
const writes = new DashboardDbLane(false);
const lanes: Record<DashboardDbTaskName, DashboardDbLane> = {
  initialize: writes,
  keywordPage: interactiveReads,
  readKeywordTargets: interactiveReads,
  readFailedKeywordTargets: interactiveReads,
  matchingKeywordTargets: interactiveReads,
  matchingAppKeywordTargets: interactiveReads,
  keywordRetryResult: interactiveReads,
  sidebarApps: interactiveReads,
  ownedAppsForMetadata: refreshReads,
  refreshCandidates: refreshReads,
  refreshCandidateBatch: refreshReads,
  releaseRefreshCandidates: refreshReads,
  commitKeywordAdd: writes,
  commitKeywordRemoval: writes,
  setAppKeywordFavorite: writes,
  setAppKeywordNotes: writes,
  ensureDefaultResearchAppExists: writes,
  createResearchApp: writes,
  deleteApp: writes,
  createOwnedAppIfMissing: writes,
  updateOwnedAppSnapshots: writes,
  clearFailures: writes,
  persistFailures: writes,
  commitOrderRefresh: writes,
  persistPendingEnrichmentFailures: writes,
  upsertPopularityOnly: writes,
  upsertKeywordItems: writes,
  upsertCompetitorDocs: writes,
  upsertCompetitorAppDocs: writes,
  upsertSensorTowerAppMetrics: writes,
  persistAppleRetryCooldown: writes,
  setMetadataValue: writes,
};

let initialization: Promise<void> | undefined;
export function initializeDashboardDatabase(): Promise<void> {
  initialization ??= runDashboardDbTask("initialize", []).catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

export function runDashboardDbTask<K extends DashboardDbTaskName>(
  name: K,
  args: DashboardDbArgs<K>,
  options: {
    signal?: AbortSignal; background?: boolean; app?: AppTarget; keywords?: KeywordTargets;
    keywordScopes?: AppKeywordTargets[];
  } = {}
): Promise<DashboardDbResult<K>> {
  return new Promise((resolve, reject) => {
    lanes[name].enqueue({
      request: { name, args, app: options.app, keywords: options.keywords, keywordScopes: options.keywordScopes } as DashboardDbRequest,
      resolve: (result) => resolve(result as DashboardDbResult<K>),
      reject,
      signal: options.signal,
      background: options.background ?? false,
    });
  });
}

export function withDashboardDbWrites<T>(
  background: boolean,
  operation: () => T,
  appOrScopes?: AppTarget | AppKeywordTargets[],
  scope?: KeywordTargets
): T {
  const app = Array.isArray(appOrScopes) ? undefined : appOrScopes;
  const scopes = Array.isArray(appOrScopes) ? appOrScopes : undefined;
  const targets = scope && new Map(scope.targets.map((target) => [target.keyword, target]));
  return withDbWriteDispatcher(
    (name, args) => {
      const isSessionWrite = name === "persistAppleRetryCooldown" || name === "setMetadataValue";
      const items = (scope || scopes) && scopedKeywordWrites.has(name)
        ? new Set((args[1] as KeywordWriteItem[]).map(keywordForWrite))
        : undefined;
      const keywords = scope && targets && items ? {
        country: scope.country,
        targets: [...items]
          .flatMap((keyword) => {
            const target = targets.get(keyword);
            return target ? [target] : [];
          }),
      } : undefined;
      const keywordScopes = scopes && items
        ? scopes.filter(({ scope }) => scope.country === args[0]).map(({ app, scope }) => ({
          app,
          scope: { country: scope.country, targets: scope.targets.filter(({ keyword }) => items.has(keyword)) },
        })).filter(({ scope }) => scope.targets.length > 0)
        : undefined;
      return runDashboardDbTask(name, args, { background, keywords, keywordScopes, app: isSessionWrite ? undefined : app });
    },
    operation
  );
}
