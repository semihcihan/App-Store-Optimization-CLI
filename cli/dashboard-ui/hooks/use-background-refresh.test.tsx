import { act, renderHook } from "@testing-library/react";
import { useBackgroundRefresh } from "./use-background-refresh";

function deferred<T>() {
  let finish!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { finish = resolve; });
  return { promise, finish };
}

function response(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function refreshStatus(
  runId: string,
  status: "running" | "completed" | "failed" | "stopped",
  options: { stopRequested?: boolean; requiresReauthentication?: boolean } = {}
) {
  return response(200, {
    success: true,
    data: {
      runId, status, ...options,
      counters: { eligibleKeywordCount: 0, refreshedKeywordCount: 0 },
    },
  });
}

function renderRefresh(requestReauthentication = jest.fn(async () => false)) {
  const onRunCompleted = jest.fn(async () => {});
  const showError = jest.fn();
  const hook = renderHook(() => useBackgroundRefresh({
    authStatus: "in_progress",
    requestReauthentication,
    onRunCompleted,
    showError,
  }));
  return { ...hook, onRunCompleted, showError };
}

const originalFetch = global.fetch;

beforeEach(() => jest.useFakeTimers());

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
});

it.each(["manual", "replacement"])(
  "ignores a superseded poll and ties manual completion feedback to the %s run",
  async (completedRun) => {
    const oldRead = deferred<Response>();
    const getStatus = jest.fn<Promise<Response>, [RequestInit | undefined]>()
      .mockReturnValueOnce(oldRead.promise)
      .mockResolvedValueOnce(refreshStatus("manual", "running"))
      .mockResolvedValueOnce(refreshStatus(completedRun, "completed"));
    global.fetch = async (input, init) => {
      if (input === "/api/aso/refresh-status") return getStatus(init);
      if (input === "/api/aso/refresh/start") return refreshStatus("manual", "running");
      throw new Error(`Unexpected request: ${String(input)}`);
    };
    const { result, onRunCompleted } = renderRefresh();

    await act(async () => result.current.start());
    expect(getStatus.mock.calls[0][0]?.signal?.aborted).toBe(true);
    await act(async () => oldRead.finish(refreshStatus("startup", "completed")));
    expect(onRunCompleted).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ settingsStatus: "Refreshing", settingsAction: "stop" });

    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(onRunCompleted).toHaveBeenCalledTimes(1);
    if (completedRun === "manual") {
      expect(result.current.settingsStatus).toBe("Refreshed");
      expect(result.current.getBanner(false)).toMatchObject({ text: "Refreshed." });
      await act(async () => jest.advanceTimersByTimeAsync(4_000));
    }
    expect(result.current).toMatchObject({ settingsStatus: "", settingsAction: "start" });
    expect(result.current.getBanner(false)).toBeNull();
  }
);

it("reconciles a superseded stop and stops only the run the control was rendered for", async () => {
  const oldStop = deferred<Response>();
  const getStatus = jest.fn<Promise<Response>, []>()
    .mockResolvedValueOnce(refreshStatus("old", "running"))
    .mockResolvedValueOnce(refreshStatus("new", "running"))
    .mockResolvedValueOnce(refreshStatus("new", "running", { stopRequested: true }))
    .mockResolvedValueOnce(refreshStatus("new", "stopped"));
  const postStop = jest.fn<Promise<Response>, [unknown]>()
    .mockReturnValueOnce(oldStop.promise)
    .mockResolvedValueOnce(refreshStatus("new", "running", { stopRequested: true }));
  global.fetch = async (input, init) => {
    if (input === "/api/aso/refresh-status") return getStatus();
    if (input === "/api/aso/refresh/stop") return postStop(JSON.parse(String(init?.body)));
    throw new Error(`Unexpected request: ${String(input)}`);
  };
  const { result, showError, onRunCompleted } = renderRefresh();
  await act(async () => {});

  const stopOld = result.current.stop;
  act(() => { void stopOld(); });
  expect(postStop).toHaveBeenCalledWith({ runId: "old" });
  expect(result.current).toMatchObject({ settingsStatus: "Stopping refresh", settingsAction: null });

  await act(async () => oldStop.finish(response(409, { success: false, errorCode: "REFRESH_CHANGED" })));
  expect(showError).not.toHaveBeenCalled();
  expect(result.current).toMatchObject({ settingsStatus: "Refreshing", settingsAction: "stop" });
  await act(async () => stopOld());
  expect(postStop).toHaveBeenCalledTimes(1);

  await act(async () => result.current.stop());
  expect(postStop).toHaveBeenLastCalledWith({ runId: "new" });
  expect(result.current).toMatchObject({ settingsStatus: "Stopping refresh", settingsAction: null });
  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(result.current).toMatchObject({ settingsStatus: "", settingsAction: "start" });
  expect(result.current.getBanner(false)).toBeNull();
  expect(onRunCompleted).not.toHaveBeenCalled();
});

it("resumes only the current failed run when two runs joined the same sign-in", async () => {
  const signIn = deferred<boolean>();
  const requestReauthentication = jest.fn(() => signIn.promise);
  const readStatus = jest.fn<Promise<Response>, []>()
    .mockResolvedValueOnce(refreshStatus("first", "failed", { requiresReauthentication: true }))
    .mockResolvedValueOnce(refreshStatus("second", "failed", { requiresReauthentication: true }))
    .mockResolvedValue(refreshStatus("resumed", "running"));
  const postResume = jest.fn(async (_path: string) => refreshStatus("resumed", "running"));
  global.fetch = async (input) => {
    if (input === "/api/aso/refresh-status") return readStatus();
    if (String(input).startsWith("/api/aso/refresh/start?")) return postResume(String(input));
    throw new Error(`Unexpected request: ${String(input)}`);
  };
  const { result } = renderRefresh(requestReauthentication);
  await act(async () => {});
  expect(requestReauthentication).toHaveBeenCalledTimes(1);
  expect(result.current.blockedBySignIn).toBe(true);
  expect(result.current.getBanner(false)).toMatchObject({ text: "Reauthenticating with Apple..." });

  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(requestReauthentication).toHaveBeenCalledTimes(2);
  await act(async () => signIn.finish(true));

  expect(postResume.mock.calls).toEqual([["/api/aso/refresh/start?resumeRunId=second"]]);
  expect(result.current).toMatchObject({ blockedBySignIn: false, settingsStatus: "Refreshing", settingsAction: "stop" });
});
