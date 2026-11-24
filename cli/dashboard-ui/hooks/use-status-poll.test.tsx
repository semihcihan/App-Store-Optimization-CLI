import { act, renderHook } from "@testing-library/react";
import { useStatusPoll } from "./use-status-poll";

it("waits for each status read and ignores a read superseded by an action", async () => {
  jest.useFakeTimers();
  const originalFetch = global.fetch;
  const pending: Array<(response: Response) => void> = [];
  const fetchStatus = jest.fn((_url: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((resolve) => {
    pending.push(resolve);
  }));
  global.fetch = fetchStatus;
  const apply = jest.fn();
  const response = (status: string) => ({
    ok: true,
    json: async () => ({ success: true, data: status }),
  } as Response);
  const { result, unmount } = renderHook(() => useStatusPoll("/status", true, 500, apply));

  try {
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTimeAsync(2000));
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    let finish: (() => void) | undefined;
    act(() => { finish = result.current(); });
    expect(fetchStatus.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(result.current()).toBeUndefined();
    await act(async () => { finish?.(); });
    expect(fetchStatus).toHaveBeenCalledTimes(2);

    await act(async () => { pending[1](response("current")); });
    await act(async () => { pending[0](response("stale")); });
    expect(apply.mock.calls).toEqual([["current"]]);
    await act(() => jest.advanceTimersByTimeAsync(500));
    expect(fetchStatus).toHaveBeenCalledTimes(3);
  } finally {
    unmount();
    global.fetch = originalFetch;
    jest.useRealTimers();
  }
});
