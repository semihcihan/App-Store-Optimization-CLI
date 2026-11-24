// Run only as an isolated child of dashboard-perf.js. Install the HTTP fixture
// before the dashboard modules create their Axios clients.
const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const { setTimeout: delay } = require("node:timers/promises");
const axios = require("axios");

const [sizeArg, scenario, trial, reauthTerm] = process.argv.slice(2);
const size = Number(sizeArg);
const ownedId = process.env.ASO_PRIMARY_APP_ID;
const notify = (type, data) => process.send({ type, data });
const releases = new Map();

function hold(name) {
  assert(!releases.has(name), `Already waiting on ${name}`);
  return new Promise((resolve) => {
    releases.set(name, resolve);
    notify(`${name}-waiting`);
  });
}

function rejectNetwork() {
  notify("unexpected-network");
  throw new Error("Unexpected outbound network call in dashboard benchmark");
}

http.request =
  http.get =
  https.request =
  https.get =
  globalThis.fetch =
    rejectNetwork;
axios.defaults.adapter = async (config) => {
  const { hostname, pathname } = new URL(config.url, config.baseURL);
  const response = (data = {}, headers = {}, status = 200) => ({
    status,
    statusText: String(status),
    data,
    headers,
    config,
  });

  if (hostname === "registry.npmjs.org" && pathname === "/aso-cli/latest") {
    return response({ version: require("../package.json").version });
  }
  if (hostname === "apps.apple.com" && pathname === `/us/app/id${ownedId}`) {
    assert.equal(scenario, "stale-metadata");
    await hold("metadata");
    return response(JSON.stringify({
      data: [{ data: {
        lockup: { title: "Fixture Owned Updated" },
        shelfMapping: { productRatings: { items: [{ ratingAverage: 4.5, totalNumberOfRatings: 120 }] } },
      } }],
    }));
  }
  if (hostname === "idmsa.apple.com") {
    switch (pathname) {
      case "/appleauth/auth/signin/init":
        return response({
          iteration: 20000,
          salt: "Zml4dHVyZQ==",
          b: "Ag==",
          c: "fixture",
          protocol: "s2k",
        });
      case "/appleauth/auth/signin":
        await hold("auth");
        return response(
          {},
          {
            "x-apple-hc-bits": "18",
            "x-apple-hc-challenge": `dashboard-fixture-${size}-${trial}`,
          }
        );
      case "/appleauth/auth/signin/complete": {
        const proof = config.headers.get("X-Apple-HC");
        const counter = Number(proof?.split(":").at(-1));
        assert(
          Number.isSafeInteger(counter) && counter >= 0,
          "Missing synthetic proof counter"
        );
        notify("proof-attempts", counter + 1);
        return response();
      }
      case "/appleauth/auth/authorize/signin":
      case "/IDMSWebAuth/signin":
        return response();
    }
  }
  if (hostname === "app-ads.apple.com" && pathname === "/cm/app") {
    return response();
  }
  return rejectNetwork();
};

const { getDb } = require("../cli/db/store");
const { startDashboard } = require("../cli/dashboard-server/server");
const {
  asoKeychainService,
} = require("../cli/services/auth/aso-keychain-service");
const {
  keywordPipelineService,
} = require("../cli/services/keywords/keyword-pipeline-service");
const {
  AsoAuthReauthRequiredError,
} = require("../cli/services/keywords/aso-popularity-service");
const { DEFAULT_RESEARCH_APP_ID } = require("../cli/shared/aso-research");
const { logger } = require("../cli/utils/logger");

asoKeychainService.isAvailable = async () => false;
asoKeychainService.loadCredentials = async () => {
  await hold("keychain");
  return { appleId: "fixture@example.invalid", password: "fixture" };
};

// Keep the real refresh manager and candidate selection. Hold its first batch
// at the upstream boundary so we can check the UI before the batch returns.
keywordPipelineService.refreshStartup = async () => {
  await hold("refresh");
  return [];
};

let needsReauth = true;
const runPopularityStage = keywordPipelineService.runPopularityStage.bind(
  keywordPipelineService
);
keywordPipelineService.runPopularityStage = async (
  country,
  keywords,
  options
) => {
  assert.deepEqual(keywords, [reauthTerm]);
  if (needsReauth) {
    needsReauth = false;
    throw new AsoAuthReauthRequiredError("Synthetic Apple session expired");
  }
  return runPopularityStage(country, keywords, options);
};

function seedDatabase() {
  const db = getDb();
  const now = Date.now();
  const fresh = new Date(now + 30 * 86400000).toISOString();
  const expired = new Date(0).toISOString();
  const appIds = Array.from({ length: 200 }, (_, i) => String(900000000 + i));
  const orders = [2, 20, 60, 170, null].map((rank) => {
    const order = [...appIds];
    if (rank !== null) order[rank - 1] = ownedId;
    return JSON.stringify(order);
  });
  const app = db.prepare(
    "INSERT INTO owned_apps(id, kind, name) VALUES (?, ?, ?)"
  );
  const ratings = db.prepare(
    "INSERT INTO owned_app_country_ratings(app_id, country, last_fetched_at) VALUES (?, 'US', ?)"
  );
  const keyword = db.prepare(`
    INSERT INTO aso_keywords (
      country, normalized_keyword, keyword, popularity, difficulty_score,
      min_difficulty_score, app_count, is_brand_keyword, keyword_match,
      ordered_app_ids, created_at, updated_at, order_expires_at, popularity_expires_at
    ) VALUES ('US', ?, ?, ?, ?, 12, 200, ?, 'none', ?, ?, ?, ?, ?)
  `);
  const association = db.prepare(`
    INSERT INTO app_keywords(app_id, keyword, country, previous_position, added_at)
    VALUES (?, ?, 'US', ?, ?)
  `);
  db.transaction(() => {
    app.run(DEFAULT_RESEARCH_APP_ID, "research", "Research");
    app.run(ownedId, "owned", "Fixture Owned");
    ratings.run(
      ownedId,
      scenario === "stale-metadata" ? expired : new Date(now).toISOString()
    );
    if (scenario === "fresh") {
      const updated = new Date(now).toISOString();
      keyword.run(
        reauthTerm,
        reauthTerm,
        10,
        20,
        0,
        orders[0],
        updated,
        updated,
        fresh,
        fresh
      );
    }
    for (let i = 0; i < size; i += 1) {
      const term = `fixture-${String(i).padStart(6, "0")}`;
      const updated = new Date(now - (i % 271) * 1000).toISOString();
      const orderExpiry = scenario === "eligible" ? expired : fresh;
      keyword.run(
        term,
        term,
        i % 100,
        10 + (i % 90),
        i % 2,
        orders[i % 5],
        updated,
        updated,
        orderExpiry,
        fresh
      );
      association.run(DEFAULT_RESEARCH_APP_ID, term, null, updated);
      association.run(ownedId, term, 1 + (i % 100), updated);
    }
  })();
  db.exec("ANALYZE");
}

async function main() {
  seedDatabase();
  const tickMs = 10;
  let lastTick = performance.now();
  const loopDelays = [];
  const tickDelay = (now) => Math.max(0, now - lastTick - tickMs);
  setInterval(() => {
    const now = performance.now();
    loopDelays.push(tickDelay(now));
    lastTick = now;
  }, tickMs).unref();
  process.on("message", (command) => {
    if (command === "reset-delay") {
      loopDelays.length = 0;
      lastTick = performance.now();
      notify("delay-reset");
    } else if (command === "read-delay") {
      const pendingDelay = tickDelay(performance.now());
      const delays = [...loopDelays];
      // An IPC reply can run before the timer callback after a blocked turn.
      if (pendingDelay > 0) delays.push(pendingDelay);
      delays.sort((a, b) => a - b);
      notify("delay", {
        samples: delays.length,
        p95Ms: delays[Math.ceil(0.95 * delays.length) - 1] ?? null,
        maxMs: delays.at(-1) ?? null,
      });
    } else {
      const release = releases.get(command);
      assert(release, `No pending fixture response for ${command}`);
      releases.delete(command);
      release();
    }
  });
  process.on("disconnect", () => process.exit());

  // startDashboard logs the bound address immediately before startup refresh.
  logger.info = (message) => {
    const match = /^ASO Dashboard: (http:\/\/127\.0\.0\.1:\d+)$/.exec(message);
    if (match) notify("listening", { origin: match[1], at: Date.now() });
  };
  await delay(tickMs);
  await startDashboard(false);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
