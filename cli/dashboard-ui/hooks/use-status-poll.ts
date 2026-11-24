import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet } from "../app-helpers";
import { useLatestRead } from "./use-latest-read";

export function useStatusPoll<T>(
  path: string,
  enabled: boolean,
  intervalMs: number,
  applyStatus: (status: T) => void
): () => (() => void) | undefined {
  const { start, cancel } = useLatestRead();
  const actionInFlight = useRef(false);
  const actionRevision = useRef(0);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled || actionInFlight.current || revision !== actionRevision.current) return;
    const signal = start();
    let timer: number | undefined;
    const poll = async () => {
      if (signal.aborted) return;
      try {
        const status = await apiGet<T>(path, signal);
        if (!signal.aborted) applyStatus(status);
      } catch {
        // Retry on the next poll while the operation is active.
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, intervalMs);
      }
    };
    void poll();
    return () => {
      cancel();
      window.clearTimeout(timer);
    };
  }, [applyStatus, cancel, enabled, intervalMs, path, revision, start]);

  return useCallback(() => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    const nextRevision = ++actionRevision.current;
    cancel();
    return () => {
      actionInFlight.current = false;
      setRevision(nextRevision);
    };
  }, [cancel]);
}
