import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { assetDisplayName, assetSourceLabel, formatAssetBytes } from "../lib/assets";
import { Drawer } from "./Drawer";

interface Props {
  sessionID?: string;
  /** Bumped by session.asset.* events so the drawer live-refreshes. */
  refreshTick?: number;
  onClose(): void;
}

type AssetType = "image" | "video" | "audio" | "document";
type Filter = "all" | AssetType;

interface AssetRow {
  id: string;
  messageID: string;
  source: string;
  type: AssetType;
  mime: string;
  name?: string;
  path?: string;
  key: string;
  bytes?: number;
  time: { created: number; updated: number };
}

interface Counts {
  image: number;
  video: number;
  audio: number;
  document: number;
}

interface ListAnswer {
  available?: boolean;
  reason?: "disabled" | "unsupported" | "unreachable";
  message?: string;
  rows?: AssetRow[];
  cursor?: string;
  counts?: Counts;
}

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "image", label: "Images" },
  { id: "video", label: "Video" },
  { id: "audio", label: "Audio" },
  { id: "document", label: "Documents" },
];

const OPEN_REASON: Record<string, string> = {
  "not-found": "This asset is no longer in the session index.",
  "missing-file": "The file this asset points at no longer exists.",
  "no-local-content": "This asset lives in a remote environment, so it cannot be opened here.",
  "blob-unavailable": "The daemon could not provide this asset's bytes.",
};

/**
 * Session assets (2.6.0, behind experimental.session_asset): the images,
 * videos, audio and documents the daemon indexes for one session. The host
 * allowlists rows and fetches blob content with the daemon's own auth; this
 * panel only lists metadata and asks the host to open the chosen asset in
 * VS Code.
 */
export function AssetsDrawer({ sessionID, refreshTick, onClose }: Props) {
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [available, setAvailable] = useState(true);
  const [reason, setReason] = useState<ListAnswer["reason"]>(undefined);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [counts, setCounts] = useState<Counts | undefined>(undefined);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);
  const requestRef = useRef(0);

  const fetchPage = useCallback(
    async (append: boolean): Promise<void> => {
      if (!sessionID) return;
      const seq = ++requestRef.current;
      setLoading(true);
      try {
        const res = await rpc.call<ListAnswer>("assets.list", {
          sessionID,
          ...(filter !== "all" ? { type: filter } : {}),
          ...(append && cursor ? { cursor } : {}),
        });
        if (seq !== requestRef.current) return;
        setAvailable(res?.available !== false);
        setReason(res?.reason);
        setHint(res?.message);
        setCounts(res?.counts);
        setRows((current) => (append ? [...current, ...(res?.rows ?? [])] : (res?.rows ?? [])));
        setCursor(res?.cursor);
        setError(undefined);
      } catch (e) {
        if (seq !== requestRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === requestRef.current) setLoading(false);
      }
    },
    [sessionID, filter, cursor],
  );

  useEffect(() => {
    setRows([]);
    setCursor(undefined);
    setAvailable(true);
    setReason(undefined);
    setHint(undefined);
    setCounts(undefined);
    setError(undefined);
    void fetchPage(false);
    // refreshTick reloads the current filter; filter change resets rows.
  }, [sessionID, filter, refreshTick]);

  const openAsset = async (row: AssetRow): Promise<void> => {
    if (!sessionID) return;
    setBusyId(row.id);
    setError(undefined);
    setNote(undefined);
    try {
      const res = await rpc.call<{ opened?: boolean; via?: string; reason?: string; message?: string }>(
        "assets.open",
        { sessionID, assetID: row.id },
      );
      if (res?.opened) {
        setNote(`Opened ${assetDisplayName(row)} in VS Code.`);
        return;
      }
      const text = res?.message ?? (res?.reason ? OPEN_REASON[res.reason] : undefined);
      setError(text ?? "The asset could not be opened.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  return (
    <Drawer title="Session assets" onClose={onClose}>
      <div className="usage-hint">
        Images, video, audio and documents indexed for the active session. Opening an asset fetches
        it with the daemon's own credentials and hands it to VS Code.
      </div>
      {!sessionID ? (
        <div className="usage-hint">Select a session first.</div>
      ) : (
        <>
          <div className="settings-actions">
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`chip${filter === item.id ? " primary" : ""}`}
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
              >
                {item.label}
                {counts && item.id !== "all" ? ` (${counts[item.id]})` : ""}
              </button>
            ))}
            <button
              type="button"
              className="chip"
              disabled={loading}
              onClick={() => void fetchPage(false)}
            >
              refresh
            </button>
          </div>
          {!available && (
            <div className="usage-hint">
              {reason === "disabled"
                ? `${hint ?? "Session assets are off on this daemon."} Turn on experimental.session_asset (or OPENCODE_FLAGS=session_asset) in the daemon's configuration.`
                : reason === "unsupported"
                  ? "This daemon does not serve session assets. They need OpenCode 2.6.0 or newer."
                  : (hint ?? "Session assets are unavailable right now.")}
            </div>
          )}
          {error && <div className="shell-error">{error}</div>}
          {note && <div className="usage-hint">{note}</div>}
          {available && !error && !loading && rows.length === 0 && (
            <div className="usage-hint">
              {filter === "all"
                ? "This session has no indexed assets."
                : `No ${filter} assets in this session.`}
            </div>
          )}
          {rows.map((row) => (
            <div key={row.id} className="shell-row">
              <div>
                <span className="chip">{row.type}</span>{" "}
                <span className="shell-cmd">{assetDisplayName(row)}</span>
              </div>
              <div className="shell-meta">
                {assetSourceLabel(row.source)}
                {row.mime ? ` · ${row.mime}` : ""}
                {row.bytes !== undefined ? ` · ${formatAssetBytes(row.bytes)}` : ""}
                {row.time?.created ? ` · ${new Date(row.time.created).toLocaleString()}` : ""}
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id}
                  onClick={() => void openAsset(row)}
                >
                  {busyId === row.id ? "opening..." : "open"}
                </button>
              </div>
            </div>
          ))}
          {cursor && (
            <div className="settings-actions">
              <button
                type="button"
                className="chip"
                disabled={loading}
                onClick={() => void fetchPage(true)}
              >
                {loading ? "loading..." : "load more"}
              </button>
            </div>
          )}
        </>
      )}
    </Drawer>
  );
}
