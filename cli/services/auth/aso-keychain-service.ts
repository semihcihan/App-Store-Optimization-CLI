import { execFile } from "child_process";
import { access } from "node:fs/promises";
import { platform } from "os";
import { logger } from "../../utils/logger";

const SECURITY_PATH = "/usr/bin/security";
const SERVICE_NAME = "aso.cli.apple";
const ACCOUNT_NAME = "default";
const ITEM_NOT_FOUND_EXIT_CODE = -25300 & 0xff; // errSecItemNotFound as a process exit status.

export interface AppleLoginCredentials {
  appleId: string;
  password: string;
}

function runSecurityCommand(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      SECURITY_PATH,
      args,
      { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      }
    );
  });
}

export class AsoKeychainService {
  async isAvailable(): Promise<boolean> {
    if (platform() !== "darwin") return false;
    try {
      await access(SECURITY_PATH);
      return true;
    } catch {
      return false;
    }
  }

  async loadCredentials(): Promise<AppleLoginCredentials | null> {
    if (!(await this.isAvailable())) return null;
    try {
      const raw = await runSecurityCommand([
        "find-generic-password",
        "-s",
        SERVICE_NAME,
        "-a",
        ACCOUNT_NAME,
        "-w",
      ]);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AppleLoginCredentials;
      if (!parsed.appleId || !parsed.password) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async saveCredentials(credentials: AppleLoginCredentials): Promise<void> {
    try {
      if (!(await this.isAvailable())) return;
      await runSecurityCommand([
        "add-generic-password",
        "-U",
        "-s",
        SERVICE_NAME,
        "-a",
        ACCOUNT_NAME,
        "-w",
        JSON.stringify(credentials),
      ]);
    } catch {
      logger.warn("Could not save Apple credentials to macOS Keychain.");
    }
  }

  async clearCredentials(): Promise<void> {
    if (platform() !== "darwin") return;
    try {
      await runSecurityCommand([
        "delete-generic-password",
        "-s",
        SERVICE_NAME,
        "-a",
        ACCOUNT_NAME,
      ]);
    } catch (error) {
      if ((error as { code?: unknown })?.code !== ITEM_NOT_FOUND_EXIT_CODE) throw error;
    }
  }
}

export const asoKeychainService = new AsoKeychainService();
