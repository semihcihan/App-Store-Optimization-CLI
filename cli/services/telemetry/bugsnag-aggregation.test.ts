import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { AllKeywordsFailedError } from "../keywords/keyword-failure-summary";
import { initializeBugsnag } from "../../shared/telemetry/bugsnag-shared";
import { reportBugsnagError } from "./error-reporter";

jest.mock("./instrument", () => ({}));

describe("Bugsnag delivery across CLI runs", () => {
  const delivered: Array<{ error: Error; data: Record<string, unknown> }> = [];
  let home: string;
  let version: string;
  let now: number;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "aso-telemetry-"));
    jest.spyOn(os, "homedir").mockReturnValue(home);
    now = Date.now();
    jest.spyOn(Date, "now").mockImplementation(() => now);
    version = "1.0.0";
    delivered.length = 0;
    initializeBugsnag({ apiKey: "test-key", isDevelopment: false });
    jest.requireMock("@bugsnag/js").notify.mockImplementation(
      (error: Error, onError: (event: unknown) => unknown) => {
        const data = {};
        const result = onError({
          app: { version },
          addMetadata: (_key: string, values: object) => Object.assign(data, values),
        });
        if (result !== false) delivered.push({ error, data });
      }
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  function batch(statuses: number[], stage: "enrichment" | "order" = "enrichment") {
    const error = new AllKeywordsFailedError(statuses.map((statusCode) => ({
      keyword: "private term\n    at private term",
      message: "upstream failure",
      reasonCode: "UPSTREAM_ERROR",
      statusCode,
      stage,
      attempts: 2,
      retryable: statusCode !== 403,
    })));
    reportBugsnagError(error, { command: "keywords", context: { message: error.message } });
    expect(error.message).toContain("private term");
  }

  it("combines throttling across batch sizes while preserving stage, status mix and release", () => {
    batch([429]);
    batch([429, 429]);
    batch([429], "order");
    batch([503]);
    batch([403, 429]);
    batch([403, 429]);
    expect(delivered).toHaveLength(5);
    expect(delivered[0].error.message).not.toContain("private term");
    expect(delivered[0].error.stack).not.toContain("private term");
    expect(JSON.stringify(delivered)).not.toContain("private term");
    version = "1.1.0";
    batch([429]);
    expect(delivered).toHaveLength(6);
    version = "1.0.0";
    now += 15 * 60_000;
    batch([429]);
    expect(delivered[6].data).toMatchObject({ deduped_count: 1 });
  });

  it("separates Apple transport failures by operation and leaves unrelated network errors visible", () => {
    for (let i = 0; i < 2; i++) {
      const error = Object.assign(new Error("reset"), { code: "ECONNRESET" });
      for (const operation of ["request", "signin-complete"]) {
        reportBugsnagError(error, { telemetryHint: { upstreamProvider: "apple-auth", operation } });
      }
      reportBugsnagError(error, { source: "internal" });
    }
    expect(delivered.map(({ data }) => data.operation)).toEqual([
      "request", "signin-complete", "unknown", "unknown",
    ]);
  });

  it("groups transient auth failures but never hides unknown responses or internal errors", () => {
    for (let i = 0; i < 2; i++) {
      for (const status of [503, 400]) {
        reportBugsnagError(Object.assign(new Error("login"), {
          name: "AppleAuthResponseError", reason: "unknown", status,
        }), { command: "auth" });
      }
      reportBugsnagError(Object.assign(new Error("readonly"), { code: "SQLITE_READONLY" }));
    }
    expect(delivered.map(({ error }) => error.message)).toEqual([
      "login", "login", "readonly", "login", "readonly",
    ]);
  });

  it("keeps the first Apple cooldown visible and drops intermediate retry attempts", () => {
    const error = Object.assign(new Error("deferred"), { name: "AppleRetryCooldownError", statusCode: 429 });
    reportBugsnagError(error, { telemetryHint: { isTerminal: false } });
    expect(delivered).toHaveLength(0);
    reportBugsnagError(error);
    reportBugsnagError(error);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].data.telemetryClassification).toBe("upstream_terminal_failure");
  });

  it("samples recovered and optional App Store failures separately from unresolved drift", () => {
    const drift = (outcome: string, kind: string) => reportBugsnagError(new Error("drift"), {
      operation: "appstore.search-page",
      recoveryOutcome: outcome,
      driftKind: kind,
      telemetryHint: {
        classification: "apple_contract_change",
        upstreamProvider: "apple-appstore",
        isTerminal: outcome === "unresolved",
      },
    });
    for (let i = 0; i < 2; i++) {
      drift("recovered", "missing_lockup");
      drift("optional_localization_unavailable", "missing_mapping");
      drift("unresolved", "missing_lockup");
      now += 60 * 60_000;
    }
    expect(delivered).toHaveLength(4);
    now += 24 * 60 * 60_000;
    drift("recovered", "missing_lockup");
    expect(delivered[4].data).toMatchObject({ deduped_count: 1 });
  });

  it("still sends the original signal if the local counter store cannot be opened", () => {
    writeFileSync(join(home, ".aso"), "unavailable");
    batch([503]);
    expect(delivered).toHaveLength(1);
  });
});
