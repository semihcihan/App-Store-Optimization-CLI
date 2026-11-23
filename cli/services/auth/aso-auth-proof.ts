import { join } from "node:path";
import { Worker } from "node:worker_threads";

type AuthProofJobs = {
  hashcash: {
    input: { bits: number; challenge: string };
    result: string;
  };
  sirpPublicKey: {
    input: null;
    result: { aHex: string; aPublicHex: string };
  };
  sirpProof: {
    input: {
      aHex: string;
      aPublicHex: string;
      username: string;
      encryptedPasswordHex: string;
      saltHex: string;
      bHex: string;
    };
    result: { m1Hex: string; m2Hex: string };
  };
};

export type AuthProofJob = {
  [K in keyof AuthProofJobs]: { kind: K; input: AuthProofJobs[K]["input"] };
}[keyof AuthProofJobs];

export async function runAuthProof<K extends keyof AuthProofJobs>(
  kind: K,
  input: AuthProofJobs[K]["input"],
  timeoutMs = 60_000
): Promise<AuthProofJobs[K]["result"]> {
  // A worker only lives for one computation, including when it times out.
  const worker = new Worker(join(__dirname, "aso-auth-proof-worker.js"), {
    workerData: { kind, input },
    env: {},
    execArgv: [],
  });
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await new Promise<AuthProofJobs[K]["result"]>((resolve, reject) => {
      const fail = () =>
        reject(new Error("Could not compute the Apple sign-in proof."));
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", resolve);
      timeout = setTimeout(
        () =>
          reject(
            new Error("Apple sign-in proof timed out. Try signing in again.")
          ),
        timeoutMs
      );
    });
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}
