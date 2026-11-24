import { useCallback, useEffect, useState } from "react";

const STATUS_MESSAGE_TIMEOUT_MS = 4000;

export function useDashboardFeedback() {
  const [loadingText, setLoadingText] = useState("");
  const [errorText, setErrorText] = useState("");
  const [successText, setSuccessText] = useState("");

  const showFeedback = useCallback(({ error = "", success = "" }: { error?: string; success?: string }) => {
    setErrorText(error);
    setSuccessText(success);
  }, []);

  return { loadingText, errorText, successText, setLoadingText, setErrorText, setSuccessText, showFeedback };
}

export type DashboardFeedback = ReturnType<typeof useDashboardFeedback>;

export function StatusBanners({ feedback, loadingText }: { feedback: DashboardFeedback; loadingText: string }) {
  const { errorText, successText, setErrorText, setSuccessText } = feedback;
  const showLoading = loadingText !== "";
  const showError = !showLoading && errorText !== "";
  const showSuccess = !showLoading && !showError && successText !== "";

  useEffect(() => {
    if (!errorText || showLoading) return;
    const timeout = window.setTimeout(() => setErrorText(""), STATUS_MESSAGE_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [errorText, showLoading, setErrorText]);

  useEffect(() => {
    if (!successText || showLoading) return;
    const timeout = window.setTimeout(() => setSuccessText(""), STATUS_MESSAGE_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [successText, showLoading, setSuccessText]);

  return (
    <div className="status-slot" aria-live="polite">
      <p id="loading-text" className={`loading-text ${showLoading ? "visible" : ""}`}>
        {loadingText}
      </p>
      <p id="add-error" className={`error ${showError ? "visible" : ""}`}>
        {errorText}
      </p>
      <p id="add-success" className={`success ${showSuccess ? "visible" : ""}`}>
        {successText}
      </p>
    </div>
  );
}
