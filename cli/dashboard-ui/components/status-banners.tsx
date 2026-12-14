import { useCallback, useEffect, useState } from "react";

const STATUS_MESSAGE_TIMEOUT_MS = 4000;

export type StatusMessage = string | Array<{ tone: "success" | "error" | "neutral"; text: string }>;
export type Feedback = { error?: StatusMessage; success?: StatusMessage };

export function statusMessageText(message: StatusMessage) {
  return typeof message === "string" ? message : message.map(({ text }) => text).join(" ");
}

export function StatusMessageContent({ message }: { message: StatusMessage }) {
  if (typeof message === "string") return message;
  return message.map(({ tone, text }, index) => (
    <span key={index} className={`status-${tone}`}>{index > 0 && " "}{text}</span>
  ));
}

export function useDashboardFeedback() {
  const [loadingText, setLoadingText] = useState("");
  const [errorText, setErrorText] = useState<StatusMessage>("");
  const [successText, setSuccessText] = useState<StatusMessage>("");

  const showFeedback = useCallback(({ error = "", success = "" }: Feedback) => {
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
      <p id="add-error" className={`error ${showError ? "visible" : ""}`} title={statusMessageText(errorText)}>
        <StatusMessageContent message={errorText} />
      </p>
      <p id="add-success" className={`success ${showSuccess ? "visible" : ""}`} title={statusMessageText(successText)}>
        <StatusMessageContent message={successText} />
      </p>
    </div>
  );
}
