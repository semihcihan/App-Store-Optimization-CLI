import { act, renderHook, waitFor } from "@testing-library/react";
import { useAuthFlow } from "./use-auth-flow";
import { useKeywordActions } from "./use-keyword-actions";

function deferredResponse() {
  let finish!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { finish = resolve; });
  return { response, finish };
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function authResponse(status: "in_progress" | "succeeded" | "failed", operationId: string) {
  return jsonResponse(200, {
    success: true,
    data: { status, operationId, canPrompt: true, pendingPrompt: null },
  });
}

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  sessionStorage.clear();
});

it("follows a credential prompt that starts before the browser observes cookie renewal completing", async () => {
  const renewalStatus = deferredResponse();
  const redirect = (operationId: string) => jsonResponse(409, {
    success: false, errorCode: "AUTH_IN_PROGRESS", actionResumeId: "action", operationId,
  });
  const scope = { appId: "research", country: "US" };
  const post = jest.fn<Promise<Response>, [unknown]>()
    .mockResolvedValueOnce(redirect("renewal"))
    .mockResolvedValueOnce(redirect("credentials"))
    .mockResolvedValueOnce(jsonResponse(200, {
      success: true, data: { requestedCount: 1, succeededCount: 1, failedCount: 0, scope },
    }));
  const prompt = { kind: "verification_code" as const, id: "code", title: "Verify", message: "Enter code", digits: 6 };
  const pendingCredentials = jsonResponse(200, {
    success: true,
    data: { status: "in_progress", operationId: "credentials", canPrompt: true, pendingPrompt: prompt },
  });
  const readAuth = jest.fn<Promise<Response>, []>()
    .mockResolvedValueOnce(authResponse("succeeded", "earlier"))
    .mockReturnValueOnce(renewalStatus.response)
    .mockResolvedValue(pendingCredentials);
  global.fetch = (input, init) => {
    switch (String(input)) {
      case "/api/aso/keywords/force-refresh": return post(JSON.parse(String(init?.body)));
      case "/api/aso/auth/status": return readAuth();
      case "/api/aso/auth/respond": return Promise.resolve(authResponse("succeeded", "credentials"));
      default: throw new Error(`Unhandled dashboard request: ${String(input)}`);
    }
  };

  const showFeedback = jest.fn();
  const { result } = renderHook(() => {
    const auth = useAuthFlow();
    const actions = useKeywordActions({
      requestReauthentication: auth.requestKeywordReauthentication,
      dismissSupersededSignIn: auth.dismissSupersededSignIn,
      openSetupForAccessError: () => false,
      refreshKeywords: jest.fn(async () => {}),
      reloadApps: jest.fn(async () => {}),
      clearSubmittedInput: jest.fn(),
      showFeedback,
    });
    return { actions, auth };
  });

  await act(async () => {
    void result.current.actions.submit({ kind: "force-refresh", target: { ...scope, keywords: ["target"] } });
  });
  await waitFor(() => expect(readAuth).toHaveBeenCalledTimes(2));
  await act(async () => renewalStatus.finish(pendingCredentials));
  expect(result.current.auth.authPendingPrompt).toEqual(prompt);
  expect(result.current.actions.forceRefreshBusy).toBe(true);
  expect(sessionStorage.getItem("aso-pending-keyword-action:force-refresh")).toBe("action");
  await act(async () => result.current.auth.submitAuthPromptResponse({ kind: prompt.kind, code: "123456" }));

  expect(post.mock.calls).toEqual([
    [{ ...scope, keywords: ["target"] }],
    [{ actionResumeId: "action" }],
    [{ actionResumeId: "action" }],
  ]);
  expect(showFeedback).toHaveBeenLastCalledWith({ success: "Force refreshed 1 keyword." });
  expect(result.current.actions.forceRefreshBusy).toBe(false);
  expect(sessionStorage.getItem("aso-pending-keyword-action:force-refresh")).toBeNull();
});

it.each(["success", "partial result", "expired reference", "new prompt"])(
  "reconciles a superseded sign-in when Force Refresh returns %s",
  async (outcome) => {
    const savedResult = deferredResponse();
    const post = jest.fn<Promise<Response>, [unknown]>()
      .mockResolvedValueOnce(jsonResponse(409, {
        success: false, errorCode: "AUTH_IN_PROGRESS", actionResumeId: "action", operationId: "original",
      }))
      .mockReturnValueOnce(savedResult.response);
    const prompt = { kind: "verification_code", id: "new-code", title: "Verify", message: "Enter code", digits: 6 };
    const readAuth = jest.fn<Promise<Response>, []>()
      .mockResolvedValueOnce(authResponse("succeeded", "earlier"))
      .mockResolvedValueOnce(authResponse("succeeded", "replacement"))
      .mockResolvedValue(jsonResponse(200, {
        success: true,
        data: { status: "in_progress", operationId: "current", pendingPrompt: prompt },
      }));
    global.fetch = (input, init) => {
      switch (String(input)) {
        case "/api/aso/keywords/force-refresh": return post(JSON.parse(String(init?.body)));
        case "/api/aso/auth/status": return readAuth();
        default: throw new Error(`Unhandled dashboard request: ${String(input)}`);
      }
    };

    const showFeedback = jest.fn();
    const { result } = renderHook(() => {
      const auth = useAuthFlow();
      const actions = useKeywordActions({
        requestReauthentication: auth.requestKeywordReauthentication,
        dismissSupersededSignIn: auth.dismissSupersededSignIn,
        openSetupForAccessError: () => false,
        refreshKeywords: async () => {},
        reloadApps: async () => {},
        clearSubmittedInput: () => {},
        showFeedback,
      });
      return { actions, auth };
    });
    const scope = { appId: "research", country: "US" };
    const partial = outcome === "partial result";
    await act(async () => {
      void result.current.actions.submit({
        kind: "force-refresh",
        target: { ...scope, keywords: partial ? ["target", "other target"] : ["target"] },
      });
    });
    await waitFor(() => expect(post).toHaveBeenLastCalledWith({ actionResumeId: "action" }));
    expect(result.current.auth.authStatusError).toBe("This sign-in was superseded. Try again.");

    if (outcome === "new prompt") {
      await act(async () => { void result.current.auth.observeSignIn("current"); });
      await waitFor(() => expect(result.current.auth.authPendingPrompt).toEqual(prompt));
    }
    await act(async () => savedResult.finish(outcome === "expired reference"
      ? jsonResponse(409, { success: false, errorCode: "RETRY_CHANGED", error: "This keyword action has expired." })
      : jsonResponse(200, {
        success: true, data: { requestedCount: partial ? 2 : 1, succeededCount: 1, failedCount: partial ? 1 : 0, scope },
      })));

    if (outcome === "expired reference") {
      expect(showFeedback).toHaveBeenLastCalledWith({ error: "This keyword action has expired." });
      expect(result.current.auth.authStatusError).toBe("This sign-in was superseded. Try again.");
    } else {
      expect(showFeedback).toHaveBeenLastCalledWith(partial
        ? { error: "Force refreshed 1 of 2 keywords. 1 failed." }
        : { success: "Force refreshed 1 keyword." });
      expect(result.current.auth.authStatusError).toBe("");
    }
    expect(result.current.auth.authModalOpen).toBe(outcome === "expired reference" || outcome === "new prompt");
    expect(result.current.actions.forceRefreshBusy).toBe(false);
    if (outcome === "new prompt") expect(result.current.auth.authPendingPrompt).toEqual(prompt);
  }
);

it.each(["matching sign-in", "superseded sign-in", "manual sign-in restart"])(
  "settles overlapping keyword actions after %s",
  async (completion) => {
    const add = deferredResponse();
    const retry = deferredResponse();
    const authStart = deferredResponse();
    const authStatus = deferredResponse();
    const resumedAdd = deferredResponse();
    const resumedRetry = deferredResponse();
    const postAdd = jest.fn<Promise<Response>, [unknown]>()
      .mockReturnValueOnce(add.response)
      .mockReturnValueOnce(resumedAdd.response);
    const postRetry = jest.fn<Promise<Response>, [unknown]>()
      .mockReturnValueOnce(retry.response)
      .mockReturnValueOnce(resumedRetry.response);
    const startSignIn = jest.fn<Promise<Response>, []>()
      .mockReturnValueOnce(authStart.response)
      .mockResolvedValueOnce(authResponse("succeeded", "manual-sign-in"));
    const readSignIn = jest.fn(() => authStatus.response);
    global.fetch = (input, init) => {
      switch (String(input)) {
        case "/api/aso/keywords": return postAdd(JSON.parse(String(init?.body)));
        case "/api/aso/keywords/retry-failed": return postRetry(JSON.parse(String(init?.body)));
        case "/api/aso/auth/start": return startSignIn();
        case "/api/aso/auth/status": return readSignIn();
        default: throw new Error(`Unhandled dashboard request: ${String(input)}`);
      }
    };

    const refreshKeywords = jest.fn(async () => {});
    const reloadApps = jest.fn(async () => {});
    const clearSubmittedInput = jest.fn();
    const showFeedback = jest.fn();
    const { result } = renderHook(() => {
      const auth = useAuthFlow();
      const actions = useKeywordActions({
        requestReauthentication: auth.requestKeywordReauthentication,
        dismissSupersededSignIn: auth.dismissSupersededSignIn,
        openSetupForAccessError: () => false,
        refreshKeywords,
        reloadApps,
        clearSubmittedInput,
        showFeedback,
      });
      return { actions, auth };
    });
    const scope = { appId: "research", instanceId: "original-instance", country: "US" };
    const addAction = {
      kind: "add" as const,
      target: { ...scope, keywords: ["new keyword"], inputKeywords: ["new keyword"] },
    };
    const retryAction = { kind: "retry" as const, target: { ...scope, failedCount: 2 } };
    const submit = result.current.actions.submit;
    act(() => {
      void submit(addAction);
      void submit(addAction);
      void submit(retryAction);
    });
    expect(postAdd).toHaveBeenCalledTimes(1);
    expect(postRetry).toHaveBeenCalledTimes(1);

    const removalIds = { "new keyword": "last-deletion" };
    await act(async () => add.finish(jsonResponse(401, {
      success: false, errorCode: "AUTH_REQUIRED", removalIds,
    })));
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(result.current.actions.requestProgress).toBe("Retrying 2 failed keywords...");

    await act(async () => retry.finish(jsonResponse(409, {
      success: false, errorCode: "AUTH_IN_PROGRESS", operationId: "sign-in", retryResumeId: "failed-associations",
    })));
    expect(result.current.actions.signInProgress).toBe("Checking Apple session for 1 keyword...");
    expect(result.current.actions).toMatchObject({ addBusy: true, retryBusy: true, requestProgress: "" });
    await act(async () => submit(retryAction));
    expect(postRetry).toHaveBeenCalledTimes(1);

    await act(async () => authStart.finish(authResponse("in_progress", "sign-in")));
    expect(readSignIn).toHaveBeenCalledTimes(2);
    if (completion === "manual sign-in restart") {
      await act(async () => authStatus.finish(authResponse("failed", "sign-in")));
      expect(result.current.auth.authModalOpen).toBe(true);
      expect(result.current.actions).toMatchObject({ addBusy: true, retryBusy: true });
      expect(postAdd).toHaveBeenCalledTimes(1);
      expect(postRetry).toHaveBeenCalledTimes(1);
      await act(async () => result.current.auth.startReauthentication());
    } else {
      const operationId = completion === "matching sign-in" ? "sign-in" : "replacement";
      await act(async () => authStatus.finish(authResponse("succeeded", operationId)));
    }

    if (completion === "superseded sign-in") {
      expect(result.current.auth.authStatusError).toBe("This sign-in was superseded. Try again.");
      expect(postAdd).toHaveBeenCalledTimes(1);
      expect(postRetry).toHaveBeenCalledTimes(1);
    } else {
      expect(postAdd.mock.calls).toEqual([
        [{ ...scope, keywords: ["new keyword"] }],
        [{ ...scope, keywords: ["new keyword"], removalIds }],
      ]);
      expect(postRetry.mock.calls).toEqual([
        [scope],
        [{ ...scope, retryResumeId: "failed-associations" }],
      ]);
      expect(result.current.actions).toMatchObject({ addBusy: true, retryBusy: true, signInProgress: "" });
      await act(async () => submit(addAction));
      expect(postAdd).toHaveBeenCalledTimes(2);

      await act(async () => resumedRetry.finish(jsonResponse(401, { success: false, errorCode: "AUTH_REQUIRED" })));
      expect(showFeedback).toHaveBeenLastCalledWith({ error: "Apple Search Ads session expired. Use Reauthenticate and retry." });
      expect(result.current.actions.retryBusy).toBe(false);
      expect(result.current.actions.requestProgress).toBe("Adding 1 keyword...");

      await act(async () => resumedAdd.finish(jsonResponse(201, { success: true, data: {} })));
      expect(clearSubmittedInput).toHaveBeenCalledWith(["new keyword"]);
      expect(reloadApps).toHaveBeenCalledTimes(1);
      expect(startSignIn).toHaveBeenCalledTimes(completion === "manual sign-in restart" ? 2 : 1);
      expect(postRetry).toHaveBeenCalledTimes(2);
    }
    expect(result.current.actions).toMatchObject({
      addBusy: false, retryBusy: false, requestProgress: "", signInProgress: "",
    });
  }
);
