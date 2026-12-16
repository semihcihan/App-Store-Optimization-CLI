import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NoiseSignature } from "./noise-signature";

const RETENTION_MS = 7 * 24 * 60 * 60_000;

// Separate from the app database so a dashboard reader or a failed command
// never needs write access to the user's data to report an error.
export function registerNoise(
  signature: NoiseSignature,
  version: string
): { shouldSend: boolean; dedupedCount: number } {
  try {
    const directory = join(homedir(), ".aso");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(JSON.stringify([version, signature.key])).digest("hex");
    // Keep native module loading out of the telemetry startup path.
    const Database: typeof import("better-sqlite3") = require("better-sqlite3");
    const db = new Database(join(directory, "bugsnag-noise.sqlite"), { timeout: 50 });
    try {
      return db.transaction(() => {
        const now = Date.now();
        db.exec(`CREATE TABLE IF NOT EXISTS reports (
          signature TEXT PRIMARY KEY, sent_at INTEGER NOT NULL, skipped INTEGER NOT NULL
        )`);
        db.prepare("DELETE FROM reports WHERE sent_at < ? OR sent_at > ?").run(now - RETENTION_MS, now);
        const previous = db.prepare("SELECT sent_at, skipped FROM reports WHERE signature = ?")
          .get(key) as { sent_at: number; skipped: number } | undefined;
        if (previous && now - previous.sent_at < signature.windowMs) {
          db.prepare("UPDATE reports SET skipped = skipped + 1 WHERE signature = ?").run(key);
          return { shouldSend: false, dedupedCount: 0 };
        }
        db.prepare("INSERT OR REPLACE INTO reports (signature, sent_at, skipped) VALUES (?, ?, 0)")
          .run(key, now);
        return { shouldSend: true, dedupedCount: previous?.skipped ?? 0 };
      }).immediate();
    } finally {
      db.close();
    }
  } catch {
    // A busy, unavailable or damaged counter store must never hide the original failure.
    return { shouldSend: true, dedupedCount: 0 };
  }
}
