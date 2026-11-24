import { useCallback, useLayoutEffect, useRef } from "react";

export function useLatestRead() {
  const active = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);

  const start = useCallback(() => {
    cancel();
    const controller = new AbortController();
    active.current = controller;
    return controller.signal;
  }, [cancel]);

  useLayoutEffect(() => cancel, [cancel]);
  return { start, cancel };
}
