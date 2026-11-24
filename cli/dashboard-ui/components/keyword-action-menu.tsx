import { createPortal } from "react-dom";
import { useMenuDismissal } from "../hooks/use-menu-dismissal";

type KeywordActionMenuProps = {
  x: number;
  y: number;
  forceRefreshDisabled: boolean;
  onForceRefresh: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onDismiss: () => void;
};

export function KeywordActionMenu(props: KeywordActionMenuProps) {
  useMenuDismissal({ selector: ".keyword-action-menu:not(.app-action-menu)", onDismiss: props.onDismiss });
  const menu = (
    <div
      className="keyword-action-menu"
      style={{ left: `${props.x}px`, top: `${props.y}px` }}
      role="menu"
      aria-label="Keyword actions"
    >
      <button
        type="button"
        className="keyword-action-item"
        role="menuitem"
        disabled={props.forceRefreshDisabled}
        onClick={props.onForceRefresh}
      >
        Force Refresh
      </button>
      <button
        type="button"
        className="keyword-action-item"
        role="menuitem"
        onClick={props.onCopy}
      >
        Copy
      </button>
      <button
        type="button"
        className="keyword-action-item danger"
        role="menuitem"
        onClick={props.onDelete}
      >
        Delete
      </button>
    </div>
  );
  return createPortal(menu, document.body);
}
