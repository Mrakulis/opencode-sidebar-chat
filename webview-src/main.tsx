import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installSelectionMenu } from "./lib/selectionMenu";
import { rpc } from "./lib/rpc";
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

// The host's listener is registered by now (lib/rpc.ts does it at module load);
// announce readiness so staged session selections, prefills and drawer requests
// can flush. Side-thread tabs use the same handshake to select their session.
rpc.postMessageToHost({ type: "hello" });
