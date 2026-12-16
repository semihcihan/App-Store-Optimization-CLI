import { accessSync, constants } from "node:fs";
import { dirname } from "node:path";
import { ASO_ENV } from "../shared/aso-env";

function isDenied(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM" || code === "EROFS";
}

function cannotWrite(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return false;
  } catch (error) {
    return isDenied((error as NodeJS.ErrnoException).code);
  }
}

export const DATABASE_ACCESS_MESSAGE =
  "Check write access to the ASO database and its parent directory, or set ASO_DB_PATH to a writable database file and retry.";

// A query-only worker can also raise SQLITE_READONLY on a writable store.
export function databaseAccessGuidance(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const { code, path } = error as NodeJS.ErrnoException;
  const file = ASO_ENV.dbPath;
  const directory = dirname(file);
  const deniedPath = isDenied(code) && (path === file || path === directory);
  const sqliteAccessError = code === "SQLITE_CANTOPEN" || code === "SQLITE_READONLY" ||
    code?.startsWith("SQLITE_READONLY_");
  // Database worker responses carry the error code without the filesystem path.
  if (!deniedPath && !sqliteAccessError && !(isDenied(code) && path == null)) return;
  if (!deniedPath && !cannotWrite(file) && !cannotWrite(directory)) return;
  return `Cannot write to "${file}". ${DATABASE_ACCESS_MESSAGE}`;
}
