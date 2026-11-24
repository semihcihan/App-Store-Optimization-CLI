import { useEffect } from "react";

export function useDismissOnEscape(onDismiss: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled, onDismiss]);
}

type MenuDismissalOptions = {
  selector: string;
  onDismiss: () => void;
  enabled?: boolean;
  applyOutsideEdit?: () => boolean;
};

export function useMenuDismissal({ selector, onDismiss, enabled = true, applyOutsideEdit }: MenuDismissalOptions) {
  useDismissOnEscape(onDismiss, enabled);

  useEffect(() => {
    if (!enabled) return;
    const isOutside = (event: MouseEvent) =>
      event.target instanceof Element && !event.target.closest(selector);

    const onMouseDown = (event: MouseEvent) => {
      if (!isOutside(event)) return;
      if (applyOutsideEdit?.() === false) {
        event.preventDefault();
        return;
      }
      onDismiss();
    };
    const onContextMenu = (event: MouseEvent) => {
      if (isOutside(event)) onDismiss();
    };

    document.addEventListener("mousedown", onMouseDown);
    // The next context menu can stop propagation as it opens.
    document.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, [enabled, selector, onDismiss, applyOutsideEdit]);
}
