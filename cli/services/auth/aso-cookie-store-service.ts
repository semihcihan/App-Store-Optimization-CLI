import fs from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import os from "os";
import path from "path";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

interface CookieStorePayload {
  cookies: StoredCookie[];
  updatedAt: string;
  version: string;
}

function cookieFileVersion(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isExpiredCookie(cookie: StoredCookie, nowSeconds: number): boolean {
  return cookie.expires > 0 && cookie.expires < nowSeconds;
}

function pruneExpiredCookies(cookies: StoredCookie[]): StoredCookie[] {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return cookies.filter((cookie) => !isExpiredCookie(cookie, nowSeconds));
}

export class AsoCookieStoreService {
  private readonly cookiePath = path.join(
    os.homedir(),
    ".aso",
    "aso-cookies.json"
  );

  async loadCookies(): Promise<StoredCookie[]> {
    return (await this.loadSession())?.cookies ?? [];
  }

  async loadSession(): Promise<{
    cookies: StoredCookie[];
    version: string;
  } | null> {
    try {
      const content = await fs.readFile(this.cookiePath, "utf8");
      const payload = JSON.parse(content) as CookieStorePayload | null;
      if (!Array.isArray(payload?.cookies)) return null;
      return {
        cookies: pruneExpiredCookies(payload.cookies),
        version: cookieFileVersion(content),
      };
    } catch {
      return null;
    }
  }

  async saveCookies(cookies: StoredCookie[]): Promise<void> {
    await this.publishCookies(cookies);
  }

  saveCookiesIfCurrent(cookies: StoredCookie[], version: string): Promise<boolean> {
    return this.publishCookies(cookies, version);
  }

  private async withWriteLock<T>(write: () => Promise<T>): Promise<T> {
    // All processes sharing the cookie file use the same crash-released SQLite lock.
    const lock = new Database(`${this.cookiePath}.lock`, { timeout: 0 });
    const deadline = performance.now() + 5_000;
    try {
      while (true) {
        try {
          lock.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (!code?.startsWith("SQLITE_BUSY") || performance.now() >= deadline) {
            throw error;
          }
          await delay(25);
        }
      }
      return await write();
    } finally {
      lock.close();
    }
  }

  private async publishCookies(
    cookies: StoredCookie[],
    expectedVersion?: string
  ): Promise<boolean> {
    const dir = path.dirname(this.cookiePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const payload: CookieStorePayload = {
      cookies: pruneExpiredCookies(cookies),
      updatedAt: new Date().toISOString(),
      version: randomUUID(),
    };
    const tempPath = `${this.cookiePath}.${payload.version}.tmp`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      return await this.withWriteLock(async () => {
        if (expectedVersion !== undefined) {
          const current = await this.loadSession();
          if (current?.version !== expectedVersion) return false;
        }
        await fs.rename(tempPath, this.cookiePath);
        return true;
      });
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  }

  async clearCookies(): Promise<void> {
    try {
      await fs.stat(path.dirname(this.cookiePath));
      await this.withWriteLock(() => fs.unlink(this.cookiePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
}

export const asoCookieStoreService = new AsoCookieStoreService();
