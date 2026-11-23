import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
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
    try {
      const payload = JSON.parse(
        await fs.readFile(this.cookiePath, "utf8")
      ) as CookieStorePayload;
      if (!Array.isArray(payload.cookies)) {
        return [];
      }
      return pruneExpiredCookies(payload.cookies);
    } catch {
      return [];
    }
  }

  async saveCookies(cookies: StoredCookie[]): Promise<void> {
    const dir = path.dirname(this.cookiePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const sanitizedCookies = pruneExpiredCookies(cookies);
    const payload: CookieStorePayload = {
      cookies: sanitizedCookies,
      updatedAt: new Date().toISOString(),
    };
    // Independent writers each publish a complete session with an atomic rename.
    const tempPath = `${this.cookiePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await fs.rename(tempPath, this.cookiePath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async clearCookies(): Promise<void> {
    try {
      await fs.unlink(this.cookiePath);
    } catch {
      return;
    }
  }
}

export const asoCookieStoreService = new AsoCookieStoreService();
