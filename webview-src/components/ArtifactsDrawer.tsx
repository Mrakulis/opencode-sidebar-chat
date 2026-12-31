import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";

interface Props {
  /** Workspace or session directory the artifact belongs to. */
  directory?: string;
  /** Bumped by artifact.updated so the list stays current while open. */
  refreshTick?: number;
  onClose(): void;
}

interface ArtifactRow {
  id: string;
  title?: string;
  provider?: string;
  sessionID?: string;
  url?: string;
  entry?: string;
}

/**
 * Published artifacts (2.2.4, opt-in via `experimental.artifacts`).
 *
 * The daemon serves them; the host fetches them with its own credentials and
 * renders a **static** artifact in a webview panel with scripts disabled. An
 * artifact backed by a `server-code`, `sqlite` or `durable-objects` provider is a
 * running program rather than a document, so the only honest action there is
 * "open it in a browser" - the panel says which one it did instead of showing an
 * empty preview.
 */
export function ArtifactsDrawer({ directory, refreshTick, onClose }: Props) {
  const [rows, setRows] = useState<ArtifactRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await rpc.call<{ available?: boolean; rows?: ArtifactRow[] }>("artifacts.list", {
        ...(directory ? { directory } : {}),
      });
      setAvailable(res?.available !== false);
      setRows(Array.isArray(res?.rows) ? res.rows : []);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [directory]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const act = async (row: ArtifactRow, action: "preview" | "browser"): Promise<void> => {
    setBusyId(row.id);
    setError(undefined);
    setNote(undefined);
    try {
      if (action === "browser") {
        if (!row.url) {
          setError("this artifact has no url to open");
          return;
        }
        await rpc.call("artifacts.openExternal", { url: row.url });
        return;
      }
      const res = await rpc.call<{
        opened?: "preview" | "external" | false;
        reason?: string;
        entry?: string;
        files?: number;
        missing?: string[];
      }>("artifacts.preview", {
        artifactID: row.id,
        ...(directory ? { directory } : {}),
      });
      if (res?.opened === "external") {
        setNote("Not a static artifact, so it was opened in your browser instead of previewed.");
        return;
      }
      if (res?.opened === false) {
        setError(
          res.reason === "no-files"
            ? "This artifact reports no files to preview."
            : res.reason === "not-available"
              ? "This daemon does not serve artifacts (2.2.4 or newer, behind experimental.artifacts)."
              : "Nothing renderable in this artifact.",
        );
        return;
      }
      const missing = res?.missing ?? [];
      setNote(
        `Previewing ${res?.entry ?? "the entry file"}` +
          (typeof res?.files === "number" ? ` (${res.files} files)` : "") +
          (missing.length > 0 ? `. Not found: ${missing.join(", ")}.` : "."),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  return (
    <Drawer title="Artifacts" onClose={onClose}>
      <div className="usage-hint">
        Artifacts the daemon published for this workspace. A static one previews here with its
        styles inlined; its scripts are disabled, and anything interactive is one click away in your
        browser. Publishing is opt-in through <code>experimental.artifacts</code>.
      </div>
      {!available && (
        <div className="usage-hint">
          This daemon does not serve artifacts. They need OpenCode 2.2.4 or newer with{" "}
          <code>experimental.artifacts</code> enabled.
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}
      {note && <div className="usage-hint">{note}</div>}
      {rows.length === 0 ? (
        <div className="usage-hint">
          {available ? "Nothing has been published in this workspace." : "No artifacts to show."}
        </div>
      ) : (
        rows.map((row) => (
          <div key={row.id} className="shell-row">
            <div>
              <span className="chip">{row.provider ?? "artifact"}</span>{" "}
              <span className="shell-cmd">{row.title ?? row.id}</span>
            </div>
            <div className="shell-meta">
              {row.entry ? `entry ${row.entry}` : row.id}
              {row.sessionID ? " · session-scoped" : ""}
            </div>
            <div className="settings-actions">
              <button
                type="button"
                className="chip primary"
                disabled={busyId === row.id}
                onClick={() => void act(row, "preview")}
              >
                preview
              </button>
              {row.url && (
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id}
                  onClick={() => void act(row, "browser")}
                >
                  open in browser
                </button>
              )}
              <button
                type="button"
                className="chip"
                disabled={busyId === row.id}
                onClick={() => void load()}
              >
                refresh
              </button>
            </div>
          </div>
        ))
      )}
    </Drawer>
  );
}
