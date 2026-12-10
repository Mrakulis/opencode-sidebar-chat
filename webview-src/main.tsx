import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installSelectionMenu } from "./lib/selectionMenu";
import "./styles.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root missing from webview html");

createRoot(rootEl).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);

// Owns the transcript's context-menu Copy: the built-in item writes nothing in
// a webview (see src/selectionText.ts), so the scroller publishes its selection
// and the contributed command writes it
installSelectionMenu();
