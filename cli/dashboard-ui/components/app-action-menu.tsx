import { createPortal } from "react-dom";
import { useMenuDismissal } from "../hooks/use-menu-dismissal";

type AppActionMenuProps = {
  x: number;
  y: number;
  onDelete: () => void;
  onDismiss: () => void;
};

export function AppActionMenu(props: AppActionMenuProps) {
  useMenuDismissal({ selector: ".app-action-menu", onDismiss: props.onDismiss });
  const menu = (
    <div
      className="keyword-action-menu app-action-menu"
      style={{ left: `${props.x}px`, top: `${props.y}px` }}
      role="menu"
      aria-label="App actions"
    >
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
