// @ts-check
const { createHash, randomBytes } = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");

/** @param {number} bits @param {string} challenge */
function buildAuthHashcash(bits, challenge) {
  const version = 1;
  const date = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
  let counter = 0;
  while (true) {
    const hc = `${version}:${bits}:${date}:${challenge}::${counter}`;
    const digest = createHash("sha1").update(hc).digest();
    const binary = Array.from(digest)
      .map((byte) => byte.toString(2).padStart(8, "0"))
      .join("");
    const prefix = binary.slice(0, bits);
    if (!prefix.includes("1")) return hc;
    counter += 1;
  }
}

/** @param {string} hex */
function normalizeHex(hex) {
  const normalized = hex.toLowerCase();
  return normalized.length % 2 === 1 ? `0${normalized}` : normalized;
}

/** @param {string} hex */
function hexToBigInt(hex) {
  const normalized = hex.replace(/\s+/g, "");
  return BigInt(`0x${normalized}`);
}

/** @param {bigint} value */
function bigIntToHex(value) {
  return normalizeHex(value.toString(16));
}

/** @param {bigint} value @param {bigint} mod */
function positiveModulo(value, mod) {
  const remainder = value % mod;
  return remainder >= 0n ? remainder : remainder + mod;
}

/** @param {bigint} base @param {bigint} exponent @param {bigint} mod */
function modPow(base, exponent, mod) {
  let result = 1n;
  let current = positiveModulo(base, mod);
  let exp = exponent;
  while (exp > 0n) {
    if ((exp & 1n) === 1n) {
      result = positiveModulo(result * current, mod);
    }
    exp >>= 1n;
    current = positiveModulo(current * current, mod);
  }
  return result;
}

const SRP_N_2048 = hexToBigInt(
  "AC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050" +
    "A37329CBB4A099ED8193E0757767A13DD52312AB4B03310DCD7F48A9DA04FD50" +
    "E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B8" +
    "55F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773B" +
    "CA97B43A23FB801676BD207A436C6481F1D2B9078717461A5B9D32E688F87748" +
    "544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6" +
    "AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB6" +
    "94B5C803D89F7AE435DE236D525F54759B65E372FCD68EF20FA7111F9E4AFF73"
);
const SRP_G_2048 = 2n;

/** @param {string} hexInput */
function srpShaHex(hexInput) {
  return createHash("sha256")
    .update(Buffer.from(hexInput, "hex"))
    .digest("hex");
}

/** @param {string} input */
function srpShaString(input) {
  return createHash("sha256").update(input).digest("hex");
}

/** @param {bigint} n @param {...(bigint|string)} parts */
function srpH(n, ...parts) {
  const nHexLength = bigIntToHex(n).length;
  const nlen = 2 * Math.floor((nHexLength * 4 + 7) / 8);

  const combined = parts
    .map((part) => {
      const hex =
        typeof part === "string" ? normalizeHex(part) : bigIntToHex(part);
      if (hex.length > nlen) {
        throw new Error(
          "Bit width does not match - client uses different prime"
        );
      }
      return `${"0".repeat(nlen - hex.length)}${hex}`;
    })
    .join("");

  const digestHex = srpShaHex(combined);
  return hexToBigInt(digestHex) % n;
}

/** @param {bigint} n @param {bigint} g */
function srpCalcK(n, g) {
  return srpH(n, n, g);
}

/** @param {string} encryptedPasswordHex @param {string} saltHex */
function srpCalcXHex(encryptedPasswordHex, saltHex) {
  const inner = srpShaHex(`3a${normalizeHex(encryptedPasswordHex)}`);
  const outer = srpShaHex(`${normalizeHex(saltHex)}${inner}`);
  return hexToBigInt(outer);
}

/** @param {string} aHex @param {string} bHex @param {bigint} n */
function srpCalcU(aHex, bHex, n) {
  return srpH(n, aHex, bHex);
}

/**
 * @param {bigint} b
 * @param {bigint} a
 * @param {bigint} k
 * @param {bigint} x
 * @param {bigint} u
 * @param {bigint} n
 * @param {bigint} g
 */
function srpCalcClientS(b, a, k, x, u, n, g) {
  const gx = modPow(g, x, n);
  const base = positiveModulo(b - k * gx, n);
  const exponent = a + x * u;
  return modPow(base, exponent, n);
}

/**
 * @param {bigint} n
 * @param {bigint} g
 * @param {string} username
 * @param {string} saltHex
 * @param {string} aHex
 * @param {string} bHex
 * @param {string} kHex
 */
function srpCalcM(n, g, username, saltHex, aHex, bHex, kHex) {
  const hxor = srpH(n, n) ^ srpH(n, g);
  const payloadHex =
    bigIntToHex(hxor) +
    srpShaString(username) +
    normalizeHex(saltHex) +
    normalizeHex(aHex) +
    normalizeHex(bHex) +
    normalizeHex(kHex);
  return createHash("sha256")
    .update(Buffer.from(payloadHex, "hex"))
    .digest("hex");
}

/** @param {string} aHex @param {string} mHex @param {string} kHex */
function srpCalcHamk(aHex, mHex, kHex) {
  const payload = Buffer.from(
    `${normalizeHex(aHex)}${normalizeHex(mHex)}${normalizeHex(kHex)}`,
    "hex"
  );
  const digestHex = createHash("sha256").update(payload).digest("hex");
  return bigIntToHex(hexToBigInt(digestHex));
}

function generateSirpPublicKey() {
  const a = hexToBigInt(randomBytes(256).toString("hex"));
  const aPublic = modPow(SRP_G_2048, a, SRP_N_2048);
  return { aHex: bigIntToHex(a), aPublicHex: bigIntToHex(aPublic) };
}

/** @param {Extract<import("./aso-auth-proof").AuthProofJob, {kind: "sirpProof"}>["input"]} input */
function computeSirpProof({
  aHex,
  aPublicHex,
  username,
  encryptedPasswordHex,
  saltHex,
  bHex,
}) {
  const a = hexToBigInt(aHex);
  const b = hexToBigInt(bHex);
  const k = srpCalcK(SRP_N_2048, SRP_G_2048);
  const x = srpCalcXHex(encryptedPasswordHex, saltHex);
  const u = srpCalcU(aPublicHex, bHex, SRP_N_2048);
  if (u === 0n) {
    throw new Error("SIRP invalid scramble parameter u=0");
  }

  const s = srpCalcClientS(b, a, k, x, u, SRP_N_2048, SRP_G_2048);
  const sHex = bigIntToHex(s);
  const kHex = srpShaHex(sHex);
  const mHex = srpCalcM(
    SRP_N_2048,
    SRP_G_2048,
    username,
    saltHex,
    aPublicHex,
    bHex,
    kHex
  );
  const m2Hex = srpCalcHamk(aPublicHex, mHex, kHex);
  return { m1Hex: mHex, m2Hex };
}

/** @param {import("./aso-auth-proof").AuthProofJob} job */
function compute(job) {
  switch (job.kind) {
    case "hashcash":
      return buildAuthHashcash(job.input.bits, job.input.challenge);
    case "sirpPublicKey":
      return generateSirpPublicKey();
    case "sirpProof":
      return computeSirpProof(job.input);
  }
}

parentPort?.postMessage(compute(workerData));
