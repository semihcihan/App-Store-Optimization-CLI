import childProcess, { type ChildProcess } from "child_process";
import fs from "node:fs/promises";
import os from "os";
import { AsoKeychainService } from "./aso-keychain-service";

describe("AsoKeychainService", () => {
  const service = new AsoKeychainService();
  const credentials = {
    appleId: "fixture@example.invalid",
    password: "fixture",
  };
  const commandOptions = {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  };

  function mockSecurityCommand(stdout: string, error: Error | null = null) {
    return jest
      .spyOn(childProcess, "execFile")
      .mockImplementation((_file, _args, _options, callback) => {
        setImmediate(() => callback!(error, stdout, ""));
        return {} as ChildProcess;
      });
  }

  beforeEach(() => {
    jest.spyOn(os, "platform").mockReturnValue("darwin");
    jest.spyOn(fs, "access").mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    { platform: "win32", hasSecurity: true },
    { platform: "linux", hasSecurity: true },
    { platform: "darwin", hasSecurity: false },
  ] as const)(
    "skips Keychain on $platform with security present=$hasSecurity",
    async ({ platform, hasSecurity }) => {
      const execFile = mockSecurityCommand("");
      jest.mocked(os.platform).mockReturnValue(platform);
      if (!hasSecurity)
        jest.mocked(fs.access).mockRejectedValue(new Error("missing"));

      await expect(service.isAvailable()).resolves.toBe(false);
      await expect(service.loadCredentials()).resolves.toBeNull();
      await service.saveCredentials(credentials);
      if (platform !== "darwin") await service.clearCredentials();
      expect(execFile).not.toHaveBeenCalled();
    }
  );

  it("waits for the security command and loads a valid payload", async () => {
    const execFile = mockSecurityCommand(JSON.stringify(credentials));

    await expect(service.loadCredentials()).resolves.toEqual(credentials);
    expect(execFile).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["find-generic-password", "-s", "aso.cli.apple", "-a", "default", "-w"],
      commandOptions,
      expect.any(Function)
    );
  });

  it.each(["{}", "not-json"])(
    "ignores malformed or incomplete credential payloads (%s)",
    async (payload) => {
      mockSecurityCommand(payload);
      await expect(service.loadCredentials()).resolves.toBeNull();
    }
  );

  it("returns null when keychain lookup fails", async () => {
    mockSecurityCommand("", new Error("not found"));
    await expect(service.loadCredentials()).resolves.toBeNull();
  });

  it("saves credentials to keychain", async () => {
    const execFile = mockSecurityCommand("");

    await service.saveCredentials(credentials);

    expect(execFile).toHaveBeenCalledWith(
      "/usr/bin/security",
      [
        "add-generic-password",
        "-U",
        "-s",
        "aso.cli.apple",
        "-a",
        "default",
        "-w",
        JSON.stringify(credentials),
      ],
      commandOptions,
      expect.any(Function)
    );
  });

  it("treats a missing entry as an already-empty Keychain store", async () => {
    const execFile = mockSecurityCommand("", Object.assign(new Error("item not found"), { code: 44 }));

    await expect(service.clearCredentials()).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["delete-generic-password", "-s", "aso.cli.apple", "-a", "default"],
      commandOptions,
      expect.any(Function)
    );
  });
  it.each(["ENOENT", 36])("reports operational clear failures (%s)", async (code) => {
    const error = Object.assign(new Error("delete failed"), { code });
    mockSecurityCommand("", error);
    await expect(service.clearCredentials()).rejects.toBe(error);
  });

});
