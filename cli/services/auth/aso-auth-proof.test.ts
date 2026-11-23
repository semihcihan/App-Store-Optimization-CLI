import { createHash } from "node:crypto";
import { runAuthProof } from "./aso-auth-proof";

describe("Apple sign-in proof worker", () => {
  it("returns the same SIRP proofs as the original implementation", async () => {
    await expect(
      runAuthProof("sirpProof", {
        aHex: "03",
        aPublicHex: "08",
        username: "fixture@example.invalid",
        encryptedPasswordHex: "ab".repeat(32),
        saltHex: "66697874757265",
        bHex: "02",
      })
    ).resolves.toEqual({
      m1Hex: "fb63e0e4c51dac3e5f42b3b9200abca281d8740bdf963e77f77ab7c9d3fa5df2",
      m2Hex: "3741f2691b5b075eb77669900b809d8d7df2616b60ffbb4b1615266e0650acf6",
    });
  });

  it("yields to the caller, terminates a timed-out proof, and accepts a retry", async () => {
    const pending = runAuthProof(
      "hashcash",
      { bits: 160, challenge: "timeout-fixture" },
      150
    );
    const outcome = expect(pending).rejects.toThrow(
      "Apple sign-in proof timed out"
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await outcome;

    const proof = await runAuthProof("hashcash", {
      bits: 8,
      challenge: "retry-fixture",
    });
    expect(proof).toMatch(/^1:8:\d{14}:retry-fixture::\d+$/);
    expect(createHash("sha1").update(proof).digest()[0]).toBe(0);
  });
});
