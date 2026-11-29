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
  options: { stopRequested?: boolean; requiresReauthentication?: boolean; authOperationId?: string; errorCode?: string } = {}
) {
  return response(200, {
    success: true,
    data: {
      runId, status, ...options,
      counters: { eligibleKeywordCount: 0, refreshedKeywordCount: 0 },
    },
  });
}

function renderRefresh(observeSignIn = jest.fn(async (_id: string) => true)) {
  const onRunCompleted = jest.fn(async () => {});
  const showError = jest.fn();
  const openSetupForAccessError = jest.fn(() => true);
  const hook = renderHook(() => useBackgroundRefresh({
    observeSignIn,
    openSetupForAccessError,
    onRunCompleted,
    showError,
  }));
  return { ...hook, onRunCompleted, showError, openSetupForAccessError };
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

it("joins only the server's pending sign-in and never starts a replacement run", async () => {
  const observeSignIn = jest.fn(async (_id: string) => true);
  const getStatus = jest.fn<Promise<Response>, []>()
    .mockResolvedValueOnce(refreshStatus("original", "running", { authOperationId: "sign-in" }))
    .mockResolvedValueOnce(refreshStatus("original", "failed", { requiresReauthentication: true }));
  global.fetch = jest.fn(async (input) => {
    if (input === "/api/aso/refresh-status") return getStatus();
    throw new Error(`Unexpected request: ${String(input)}`);
  });
  const { result } = renderRefresh(observeSignIn);
  await act(async () => {});
  expect(observeSignIn).toHaveBeenCalledWith("sign-in");
  expect(result.current.getBanner(false)?.text).toBe("Reauthenticating with Apple...");
  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(observeSignIn).toHaveBeenCalledTimes(1);
  expect(result.current.getBanner(false)).toMatchObject({ tone: "error", canRetry: true });
  expect(result.current.settingsAction).toBe("start");
});

it("opens Primary App ID setup once and observes the server's resumed refresh", async () => {
  const getStatus = jest.fn<Promise<Response>, []>()
    .mockResolvedValueOnce(refreshStatus("original", "failed", { errorCode: "PRIMARY_APP_ID_RECONFIGURE_REQUIRED" }))
    .mockResolvedValueOnce(refreshStatus("original", "failed", { errorCode: "PRIMARY_APP_ID_RECONFIGURE_REQUIRED" }))
    .mockResolvedValueOnce(refreshStatus("resumed", "running"))
    .mockResolvedValueOnce(refreshStatus("resumed", "completed"));
  global.fetch = jest.fn(async (input) => {
    if (input === "/api/aso/refresh-status") return getStatus();
    throw new Error(`Unexpected request: ${String(input)}`);
  });
  const { result, openSetupForAccessError, onRunCompleted } = renderRefresh();
  await act(async () => {});
  expect(openSetupForAccessError).toHaveBeenCalledWith(expect.objectContaining({
    errorCode: "PRIMARY_APP_ID_RECONFIGURE_REQUIRED",
  }));
  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(openSetupForAccessError).toHaveBeenCalledTimes(1);
  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(result.current.settingsAction).toBe("stop");
  await act(async () => jest.advanceTimersByTimeAsync(10_000));
  expect(onRunCompleted).toHaveBeenCalledTimes(1);
});
