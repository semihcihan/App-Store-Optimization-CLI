const assert = require("node:assert/strict");
const { execFileSync, fork } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const esbuild = require("esbuild");
const Database = require("better-sqlite3");
const { chromium } = require("playwright");

const root = resolve(__dirname, "..");
const ownedId = "888888888";
const reauthTerm = "fixture reauth";
const pageSize = 100;
const timeoutMs = 30_000;
const { values } = parseArgs({
  options: {
    sizes: { type: "string", default: "1000,10000,50000" },
    samples: { type: "string", default: "3" },
  },
});
const sizes = values.sizes.split(",").map(Number);
const samples = Number(values.samples);
assert(
  sizes.every((size) => [1000, 10000, 50000].includes(size)),
  "Use fixture sizes 1000, 10000, or 50000"
);
assert(
  Number.isSafeInteger(samples) && samples > 0,
  "Samples must be a positive integer"
);

async function buildFixture(directory) {
  execFileSync(
    process.execPath,
    [
      join(dirname(require.resolve("vite/package.json")), "bin", "vite.js"),
      "build",
      "--config",
      "cli/dashboard-ui/vite.config.ts",
      "--outDir",
      join(directory, "dashboard-public"),
    ],
    { cwd: root, stdio: ["ignore", "ignore", "inherit"] }
  );
  await esbuild.build({
    entryPoints: {
      server: join(__dirname, "dashboard-perf-server.js"),
      "dashboard-db-worker": join(root, "cli/dashboard-server/dashboard-db-worker.ts"),
      "aso-auth-proof-worker": join(
        root,
        "cli/services/auth/aso-auth-proof-worker.js"
      ),
    },
    platform: "node",
    target: "node18",
    bundle: true,
    external: ["axios", "better-sqlite3", "zod", "zod-validation-error"],
    outdir: directory,
    sourcemap: "inline",
  });
  return join(directory, "server.js");
}

function startFixture(entry, home, size, scenario, trial) {
  const child = fork(
    entry,
    [String(size), scenario, String(trial), reauthTerm],
    {
      cwd: home,
      execArgv: ["--enable-source-maps"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: {
        PATH: process.env.PATH ?? "",
        ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
        HOME: home,
        USERPROFILE: home,
        NODE_PATH: join(root, "node_modules"),
        NODE_ENV: "test",
        ASO_DB_PATH: join(home, "fixture.sqlite"),
        ASO_PRIMARY_APP_ID: ownedId,
        ASO_DASHBOARD_HOST: "127.0.0.1",
        ASO_DASHBOARD_PORT: "0",
        ASO_AUTH_MODE: "sirp",
        ASO_APPLE_WIDGET_KEY: "fixture",
      },
    }
  );
  const messages = new Map();
  let failure;
  child.on("message", ({ type, data }) => {
    if (type === "unexpected-network") {
      failure = new Error(
        "Dashboard tried to contact an upstream service outside the fixture"
      );
    } else {
      messages.set(type, data);
    }
  });
  child.on("error", (error) => {
    failure = error;
  });
  child.on("exit", (code, signal) => {
    failure ??= new Error(`Fixture server exited (${code ?? signal})`);
  });
  return {
    async waitFor(type) {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (failure) throw failure;
        if (messages.has(type)) {
          const data = messages.get(type);
          messages.delete(type);
          return data;
        }
        await delay(5);
      }
      throw new Error(
        `Timed out waiting for ${type} in ${scenario} (${size} keywords)`
      );
    },
    send: (command) => child.send(command),
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    },
  };
}

async function request(origin, path, method = "GET", json) {
  const started = performance.now();
  const res = await fetch(origin + path, {
    method,
    // A server stall can outlast the idle lifetime of a pooled connection.
    headers: { Connection: "close", ...(json && { "Content-Type": "application/json" }) },
    ...(json && { body: JSON.stringify(json) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  const ms = performance.now() - started;
  assert(res.ok, `${method} ${path} returned HTTP ${res.status}`);
  const payload = JSON.parse(body);
  assert(
    payload.success,
    `${method} ${path} returned an unsuccessful response`
  );
  return { ms, data: payload.data, bytes: Buffer.byteLength(body) };
}

async function measure(fixture, origin, action, { startup = false } = {}) {
  if (!startup) {
    fixture.send("reset-delay");
    await fixture.waitFor("delay-reset");
  }
  const healthMs = [];
  const controller = new AbortController();
  const probe = (async () => {
    do {
      healthMs.push((await request(origin, "/health")).ms);
      await delay(20, undefined, { signal: controller.signal });
    } while (!controller.signal.aborted);
  })().catch((error) => {
    if (error.name !== "AbortError") throw error;
  });
  let result;
  try {
    result = await Promise.race([action(), probe]);
  } finally {
    controller.abort();
    await probe;
  }
  fixture.send("read-delay");
  return { ...result, healthMs, serverLoop: await fixture.waitFor("delay") };
}

async function newPage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.addInitScript(() => {
    const longTasks = [];
    const collect = (entries) => longTasks.push(...entries);
    const observer = new PerformanceObserver((list) =>
      collect(list.getEntries())
    );
    observer.observe({ type: "longtask", buffered: true });
    window.readDashboardTasks = (since, until) => {
      collect(observer.takeRecords());
      return longTasks
        .filter((entry) => entry.startTime >= since && entry.startTime < until)
        .map((entry) => entry.duration);
    };
  });
  return page;
}

async function browserSample(page, since) {
  return page.evaluate((start) => {
    const now = performance.now();
    const since =
      start === "page-click"
        ? performance.getEntriesByName(start)[0].startTime
        : start;
    return {
      durationMs: now - since,
      browserLongTasksMs: window.readDashboardTasks(since, now),
    };
  }, since);
}

async function firstUsableView(page, origin, listeningAt) {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const row = document.querySelector("#keywords-tbody tr[data-keyword]");
    const input = document.querySelector("#add-keywords");
    return (
      row?.getBoundingClientRect().height > 0 &&
      input &&
      !input.disabled &&
      document.querySelector('[role="tab"][aria-selected="true"]')
    );
  });
  const sample = await browserSample(page, 0);
  assert.match(
    await page
      .locator("#keywords-tbody tr")
      .first()
      .getAttribute("data-keyword"),
    /^fixture-/
  );
  return { ...sample, listeningToUsableMs: Date.now() - listeningAt };
}

async function clickNextPage(page, origin) {
  const row = page.locator("#keywords-tbody tr").first();
  const firstTerm = await row.getAttribute("data-keyword");
  const next = page.locator("#keywords-page-next");
  await next.evaluate((button) => {
    button.addEventListener("click", () => performance.mark("page-click"), {
      once: true,
      capture: true,
    });
  });
  const response = page.waitForResponse((res) => {
    const url = new URL(res.url());
    return (
      url.origin === origin &&
      url.pathname === "/api/aso/keywords" &&
      url.searchParams.get("page") === "2"
    );
  });
  const [nextResponse] = await Promise.all([response, next.click()]);
  assert(nextResponse.ok());
  await page.waitForFunction((term) => {
    const nextTerm =
      document.querySelector("#keywords-tbody tr")?.dataset.keyword;
    return nextTerm !== undefined && nextTerm !== term;
  }, firstTerm);
  return browserSample(page, "page-click");
}

async function exerciseControls(page) {
  const since = await page.evaluate(() => performance.now());
  const input = page.locator("#add-keywords");
  await input.fill("fixture input");
  assert.equal(await input.inputValue(), "fixture input");
  const app = page.locator(`[role="tab"][data-app-id="${ownedId}"]`);
  await app.click();
  assert.equal(await app.getAttribute("aria-selected"), "true");
  return browserSample(page, since);
}

async function keywordPage(origin, size, appId, page, filter = "") {
  const query = `appId=${appId}&country=US&view=table&pageSize=${pageSize}&page=${page}${filter}`;
  const { ms, bytes, data } = await request(
    origin,
    `/api/aso/keywords?${query}`
  );
  assert.equal(data.page, page);
  assert.equal(data.totalCount, filter ? size * 0.4 : size);
  assert.equal(data.items.length, pageSize);
  return { durationMs: ms, bytes };
}

async function editDuringExternalWrite(origin, dbPath) {
  // The benchmark and dashboard are separate processes sharing the same WAL database.
  const db = new Database(dbPath, { fileMustExist: true });
  const keyword = "fixture-000000";
  const notes = "Saved while another process held the writer lock";
  let write;
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`
      UPDATE app_keywords SET notes = 'external writer'
      WHERE app_id = ? AND country = 'US' AND keyword = ?
    `).run(ownedId, keyword);
    let saved = false;
    write = request(origin, "/api/aso/keywords/notes", "PATCH", {
      appId: "research", country: "US", keyword, notes,
    }).then((response) => {
      saved = true;
      return response;
    });
    // Observe early failures immediately, then await the request after unlocking.
    void write.catch(() => {});
    await delay(50);
    const [{ data }] = await Promise.all([
      request(origin, `/api/aso/keywords?appId=${ownedId}&country=US&keyword=${keyword}`),
      request(origin, "/api/aso/auth/status"),
    ]);
    assert.equal(data.items[0].notes, "", "Page should see the committed snapshot");
    assert.equal(saved, false, "Dashboard write must wait for the external writer");
    db.exec("COMMIT");
    const response = await write;
    assert.equal(response.data.notes, notes);
    const readNote = db.prepare("SELECT notes FROM app_keywords WHERE app_id = ? AND country = 'US' AND keyword = ?");
    assert.equal(readNote.get(ownedId, keyword).notes, "external writer");
    assert.equal(readNote.get("research", keyword).notes, notes);
    return { durationMs: response.ms };
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
    await write?.catch(() => {});
  }
}

async function waitForStatus(origin, route, test) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const { data } = await request(origin, route);
    assert.notEqual(
      data.status,
      "failed",
      `${route} reported a failed fixture operation`
    );
    if (test(data)) return data;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${route} to reach the expected state`);
}

async function runFixture(browser, entry, size, scenario, trial, record) {
  const home = mkdtempSync(join(tmpdir(), "aso-dashboard-fixture-"));
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: "block",
  });
  const page = await newPage(context);
  let origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort()
  );
  const fixture = startFixture(entry, home, size, scenario, trial);
  try {
    const listening = await fixture.waitFor("listening");
    origin = listening.origin;
    const [startup, discoveryMs] = await Promise.all([
      measure(
        fixture,
        origin,
        () => firstUsableView(page, origin, listening.at),
        { startup: true }
      ),
      waitForStatus(origin, "/api/aso/refresh-status", (data) =>
        data.status === "completed" || data.counters.eligibleKeywordCount > 0
      ).then(() => Date.now() - listening.at),
    ]);
    record(`startup/${scenario}`, { ...startup, discoveryMs });

    if (scenario === "eligible") {
      await fixture.waitFor("refresh-waiting");
      const refresh = await waitForStatus(
        origin,
        "/api/aso/refresh-status",
        (data) => data.counters.eligibleKeywordCount === size
      );
      assert.equal(typeof refresh.runId, "string");
      record(
        "controls/during-refresh",
        await measure(fixture, origin, () => exerciseControls(page))
      );
      await request(origin, "/api/aso/refresh/stop", "POST", { runId: refresh.runId });
      fixture.send("refresh");
      return;
    }
    const refresh = await waitForStatus(
      origin,
      "/api/aso/refresh-status",
      (data) => data.status === "completed"
    );
    assert.equal(refresh.counters.eligibleKeywordCount, 0);
    if (scenario === "stale-metadata") {
      await fixture.waitFor("metadata-waiting");
      record(
        "controls/during-app-metadata",
        await measure(fixture, origin, () => exerciseControls(page))
      );
      await page.locator(`[role="tab"][data-app-id="${ownedId}"][aria-selected="true"]`).waitFor();
      await page.locator("#keywords-tbody tr[data-keyword]").first().waitFor();
      fixture.send("metadata");
      await page.getByRole("tab", { name: /Fixture Owned Updated/, selected: true }).waitFor();
      assert.equal(await page.locator("#add-keywords").inputValue(), "fixture input");
      return;
    }

    record(
      "browser/next-page",
      await measure(fixture, origin, () => clickNextPage(page, origin))
    );
    for (const [app, id] of [
      ["research", "research"],
      ["owned", ownedId],
    ]) {
      for (const [depth, number] of [
        ["first", 1],
        ["middle", Math.ceil(size / pageSize / 2)],
        ["last", size / pageSize],
      ]) {
        record(
          `api/${app}/${depth}`,
          await measure(fixture, origin, () =>
            keywordPage(origin, size, id, number)
          )
        );
      }
    }
    record(
      "api/owned/rank-filter",
      await measure(fixture, origin, () =>
        keywordPage(
          origin,
          size,
          ownedId,
          1,
          "&sortBy=rank&sortDir=asc&maxRank=50"
        )
      )
    );
    record(
      "api/during-external-write",
      await measure(fixture, origin, () => editDuringExternalWrite(origin, join(home, "fixture.sqlite")))
    );
    const { data: apps } = await request(origin, "/api/apps");
    const researchInstanceId = apps.find((app) => app.id === "research")?.instanceId;
    assert(researchInstanceId, "Research app should have an instance ID");
    const addRequests = [];
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        req.url() === origin + "/api/aso/keywords"
      ) {
        addRequests.push(req.postDataJSON());
      }
    });
    await page.locator("#add-keywords").fill(reauthTerm);
    await page.locator("#add-submit").click();
    await fixture.waitFor("keychain-waiting");
    record(
      "api/during-keychain",
      await measure(fixture, origin, async () => {
        const [status, cached] = await Promise.all([
          request(origin, "/api/aso/auth/status"),
          request(
            origin,
            "/api/aso/keywords?appId=research&country=US&pageSize=1"
          ),
        ]);
        assert.equal(status.data.status, "in_progress");
        assert.equal(cached.data.items.length, 1);
        return { durationMs: cached.ms };
      })
    );
    const duplicate = await fetch(origin + "/api/aso/auth/start", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).errorCode, "AUTH_IN_PROGRESS");
    fixture.send("keychain");
    await fixture.waitFor("auth-waiting");
    await page.getByText("Checking Apple session for 1 keyword...").waitFor();
    assert(await page.locator("#add-submit").isDisabled());
    const [appPage, controls] = await Promise.all([
      page.waitForResponse((res) => {
        const url = new URL(res.url());
        return (
          url.origin === origin &&
          url.pathname === "/api/aso/keywords" &&
          url.searchParams.get("appId") === ownedId
        );
      }),
      measure(fixture, origin, () => exerciseControls(page)),
    ]);
    assert(appPage.ok());
    await appPage.finished();
    record("controls/during-reauth", controls);
    const [resumed, auth] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url() === origin + "/api/aso/keywords" &&
          res.request().method() === "POST"
      ),
      measure(fixture, origin, async () => {
        const since = await page.evaluate(() => performance.now());
        const started = performance.now();
        fixture.send("auth");
        await waitForStatus(
          origin,
          "/api/aso/auth/status",
          (data) => data.status === "succeeded"
        );
        const durationMs = performance.now() - started;
        return { ...(await browserSample(page, since)), durationMs };
      }),
    ]);
    record("auth/challenge-to-success", {
      ...auth,
      proofAttempts: await fixture.waitFor("proof-attempts"),
    });
    assert.equal(resumed.status(), 201);
    for (const [appId, count] of [
      ["research", 1],
      [ownedId, 0],
    ]) {
      const query = new URLSearchParams({
        appId,
        country: "US",
        keyword: reauthTerm,
      });
      const { data } = await request(origin, `/api/aso/keywords?${query}`);
      assert.equal(
        data.totalCount,
        count,
        "The resumed add should affect the original app"
      );
    }
    const original = {
      appId: "research",
      instanceId: researchInstanceId,
      country: "US",
      keywords: [reauthTerm],
    };
    assert.deepEqual(
      addRequests,
      [original, { ...original, removalIds: { [reauthTerm]: null } }],
      "Reauthentication should resume the original add once"
    );
  } finally {
    await fixture.close();
    await context.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return { n: 0 };
  const quantile = (p) => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(1);
  return {
    n: sorted.length,
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: quantile(1),
  };
}

async function main() {
  const build = mkdtempSync(join(tmpdir(), "aso-dashboard-perf-"));
  try {
    const server = await buildFixture(build);
    const browser = await chromium.launch();
    try {
      console.log(
        JSON.stringify({
          node: process.version,
          chromium: browser.version(),
          platform: process.platform,
          arch: process.arch,
          sizes,
          samples,
        })
      );
      for (const size of sizes) {
        const results = new Map();
        const record = (name, sample) => {
          if (!results.has(name)) results.set(name, []);
          results.get(name).push(sample);
        };
        for (let trial = 1; trial <= samples; trial += 1) {
          for (const scenario of ["fresh", "eligible", "stale-metadata"]) {
            console.error(
              `Measuring ${scenario} with ${size} keywords (sample ${trial}/${samples})`
            );
            await runFixture(browser, server, size, scenario, trial, record);
          }
        }
        for (const [scenario, runs] of results) {
          console.log(
            JSON.stringify({
              size,
              scenario,
              durationMs: percentiles(runs.map((run) => run.durationMs)),
              healthMs: percentiles(runs.flatMap((run) => run.healthMs)),
              serverLoopPerRun: runs.map((run) => run.serverLoop),
              ...(runs[0].listeningToUsableMs !== undefined && {
                listeningToUsableMs: percentiles(
                  runs.map((run) => run.listeningToUsableMs)
                ),
              }),
              ...(runs[0].discoveryMs !== undefined && {
                discoveryMs: percentiles(runs.map((run) => run.discoveryMs)),
              }),
              ...(runs[0].browserLongTasksMs && {
                browserLongTasksMs: percentiles(
                  runs.flatMap((run) => run.browserLongTasksMs)
                ),
              }),
              ...(runs[0].bytes && {
                responseBytes: percentiles(runs.map((run) => run.bytes)),
              }),
              ...(runs[0].proofAttempts && {
                proofAttemptsPerRun: runs.map((run) => run.proofAttempts),
              }),
            })
          );
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
