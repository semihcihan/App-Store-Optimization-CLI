import type { ReactNode } from "react";
import { useDismissOnEscape } from "../hooks/use-menu-dismissal";

type KeywordDetailDialogProps = {
  className: string;
  title: string;
  keyword: string;
  onClose: () => void;
  children: ReactNode;
};

export function KeywordDetailDialog({ className, title, keyword, onClose, children }: KeywordDetailDialogProps) {
  useDismissOnEscape(onClose);
  return (
    <div className="dialog-backdrop" onClick={onClose} role="presentation">
      <section
        className={`dialog-card ui-card ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={`${title} for ${keyword}`}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dialog-header">
          <h2>{title} for "{keyword}"</h2>
          <button type="button" className="dialog-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </header>
        <div className="dialog-content">{children}</div>
      </section>
    </div>
  );
}
