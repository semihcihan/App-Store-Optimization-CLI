import { parentPort, workerData } from "node:worker_threads";
import { useInitializedDatabase } from "../db/store";
import {
  executeDashboardDbTask,
  type DashboardDbRequest,
  type DashboardDbResponse,
} from "./dashboard-db-tasks";

const port = parentPort!;
if (workerData.readonly) useInitializedDatabase({ readonly: true });

port.on("message", ({ name, args, app, keywords, keywordScopes }: DashboardDbRequest) => {
  let response: DashboardDbResponse;
  try {
    response = { ok: true, result: executeDashboardDbTask(name, args, app, keywords, keywordScopes) };
  } catch (error) {
    response = {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      code: (error as NodeJS.ErrnoException)?.code,
    };
  }
  port.postMessage(response);
});
