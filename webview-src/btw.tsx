import { createRoot } from "react-dom/client";
import { BtwPanel, type BtwPanelData } from "./components/BtwPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";

interface BtwEntryData extends BtwPanelData {
  theme?: string;
  density?: string;
  chatWidth?: string;
  textDirection?: string;
}

function readData(): BtwEntryData {
  try {
    const el = document.getElementById("oc2-btw-data");
    if (el?.textContent) return JSON.parse(el.textContent) as BtwEntryData;
  } catch {
    /* defaults below */
  }
  return {};
}

function applyTheme(data: BtwEntryData): void {
  const root = document.documentElement;
  if (data.theme) root.dataset.theme = data.theme;
  if (data.density) root.dataset.density = data.density;
  if (data.chatWidth) root.dataset.chatWidth = data.chatWidth;
  if (data.textDirection) root.dataset.textDirection = data.textDirection;
}

const data = readData();
applyTheme(data);
const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root missing from btw panel html");
createRoot(rootEl).render(
  <ErrorBoundary>
    <BtwPanel data={data} />
  </ErrorBoundary>,
);
