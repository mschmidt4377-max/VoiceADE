import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { clientLog, installGlobalErrorLogging } from "./lib/clientLog.ts";
import "./styles.css";

installGlobalErrorLogging();

/** A render error would otherwise blank the whole transparent window with no trace. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    clientLog(`render crash: ${error.stack}\ncomponent stack:${info.componentStack}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="p-3 text-xs text-red-300">UI crashed: {this.state.error.message}</div>;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
