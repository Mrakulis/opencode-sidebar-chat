import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";
import { Icon } from "./icons";
import { SkeletonRows } from "./Loading";

interface WorktreeRow {
  name?: string;
  directory?: string;
  branch?: string;
}

/** Git worktree manager (V2 worktree.* endpoints) — in scope per review (Q22). */
export function WorktreesDrawer({
  onClose,
  refreshTick = 0,
  onOpenSession,
}: {
  onClose(): void;
  refreshTick?: number;
  /** Create/select a session in a worktree directory. */
  onOpenSession?(sessionID: string): void;
}) {
  const [scope, setScope] = useState<string | undefined>(undefined);
  const [rows, setRows] = useState<WorktreeRow[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  /** Base branches for the picker; empty when there is no repository yet. */
  const [branches, setBranches] = useState<string[]>([]);
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState(false);
  /** Project identity, editable through `project.update`. */
  const [projectName, setProjectName] = useState("");
  const [iconColor, setIconColor] = useState("");
  const [startCommand, setStartCommand] = useState("");
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectLoaded, setProjectLoaded] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let dir = scope;
      if (!dir) {
        dir = (await rpc.call<string | undefined>("workspace.directory")) ?? undefined;
        setScope(dir);
      }
      const list = await rpc.call<Array<Record<string, unknown>>>(
        "worktree.list",
        dir ? { scope: dir } : {},
      );
      setRows(
        list.map((r) => ({
          name: typeof r.name === "string" ? r.name : undefined,
          directory:
            typeof r.directory === "string"
              ? r.directory
              : typeof r.path === "string"
                ? r.path
                : undefined,
          branch:
            typeof r.branch === "string"
              ? r.branch
              : typeof r.strategy === "string"
                ? r.strategy
                : undefined,
        })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    void load();
  }, [load]);

  // Project identity for the edit form. Read once the scope resolves, because
  // `project.current` is location-scoped.
  useEffect(() => {
    if (!scope) return;
    let live = true;
    void rpc
      .call<Record<string, unknown> | undefined>("project.current", { directory: scope })
      .then((p) => {
        if (!live || !p) return;
        setProjectName(typeof p.name === "string" ? p.name : "");
        const icon = p.icon as { color?: unknown } | undefined;
        setIconColor(typeof icon?.color === "string" ? icon.color : "");
        const commands = p.commands as { start?: unknown } | undefined;
        setStartCommand(typeof commands?.start === "string" ? commands.start : "");
        setProjectLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [scope, refreshTick]);

  /** Persist the project identity. Only the fields present are sent. */
  const saveProject = async (): Promise<void> => {
    setProjectBusy(true);
    setError(undefined);
    try {
      await rpc.call("project.update", {
        ...(scope ? { scope } : {}),
        name: projectName.trim(),
        ...(iconColor.trim() ? { iconColor: iconColor.trim() } : {}),
        startCommand: startCommand.trim(),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProjectBusy(false);
    }
  };

  // Base branches for the picker. An empty list also means "no repository yet",
  // which is what enables the Initialize button below.
  useEffect(() => {
    let live = true;
    void rpc
      .call<string[]>("vcs.branches", {})
      .then((list) => {
        if (live) setBranches(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (live) setBranches([]);
      });
    return () => {
      live = false;
    };
  }, [refreshTick]);

  // Auto-refresh when the event router bumps worktreeTick (worktree.updated/resolved).
  useEffect(() => {
    if (refreshTick > 0) void refreshAfterUpdate();
  }, [refreshTick]);

  // Re-read without re-resolving an already-known scope.
  async function refreshAfterUpdate(): Promise<void> {
    setLoading(true);
    try {
      const list = await rpc.call<Array<Record<string, unknown>>>(
        "worktree.list",
        scope ? { scope } : {},
      );
      setRows(
        list.map((r) => ({
          name: typeof r.name === "string" ? r.name : undefined,
          directory:
            typeof r.directory === "string"
              ? r.directory
              : typeof r.path === "string"
                ? r.path
                : undefined,
          branch:
            typeof r.branch === "string"
              ? r.branch
              : typeof r.strategy === "string"
                ? r.strategy
                : undefined,
        })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  const create = async (): Promise<void> => {
    setBusy(true);
    try {
      await rpc.call("worktree.create", {
        ...(scope ? { scope } : {}),
        directory: ".",
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(base ? { from: base } : {}),
      });
      setName("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Initialize a repository where there is none (2.0.23's `vcs.init`). Offered
   * only when the branch list came back empty, which is the honest signal that
   * there is nothing to cut a worktree from.
   */
  const initRepo = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await rpc.call("vcs.init", {});
      const list = await rpc.call<string[]>("vcs.branches", {}).catch(() => []);
      setBranches(Array.isArray(list) ? list : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Start a session in a worktree directory and switch to it. */ const newSession = async (
    directory: string | undefined,
  ): Promise<void> => {
    if (!directory) return;
    setBusy(true);
    setError(undefined);
    try {
      const created = await rpc.call<{ id?: string }>("session.create", { directory });
      if (created?.id) {
        onOpenSession?.(created.id);
        onClose();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Re-resolve workspace scope, re-scan the repo, then reload. */
  const refreshNow = async (): Promise<void> => {
    setScope(undefined);
    setError(undefined);
    // Ask the server to re-scan before listing: a worktree created outside
    // this drawer (by the agent, or by git) is not in the cached list yet, and
    // a button labelled Refresh should mean re-read, not re-render.
    await rpc.call("worktree.refresh", {}).catch(() => undefined);
    await load();
  };

  const remove = async (directory: string | undefined): Promise<void> => {
    if (!directory) return;
    try {
      await rpc.call("worktree.remove", {
        ...(scope ? { scope } : {}),
        directory,
        force: false,
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Drawer
      title="Worktrees"
      onClose={onClose}
      actions={
        <button
          type="button"
          className="iconbtn"
          title="Refresh"
          aria-label="Refresh"
          onClick={() => void refreshNow()}
        >
          <Icon name="refresh" />
        </button>
      }
    >
      {error && <div className="composer-error">{error}</div>}
      {projectLoaded && (
        <>
          <div className="menu-section">project</div>
          <div className="project-edit">
            <input
              className="search"
              placeholder="display name"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
            />
            <input
              className="search"
              placeholder="icon color (e.g. #7aa2f7)"
              value={iconColor}
              onChange={(e) => setIconColor(e.target.value)}
            />
            <input
              className="search"
              placeholder="start command"
              value={startCommand}
              onChange={(e) => setStartCommand(e.target.value)}
            />
            <button
              type="button"
              className="chip primary"
              disabled={projectBusy}
              onClick={() => void saveProject()}
            >
              {projectBusy ? "saving…" : "save"}
            </button>
          </div>
        </>
      )}
      {branches.length === 0 && !loading && (
        <div className="drawer-empty">
          No repository here yet.{" "}
          <button type="button" className="chip" disabled={busy} onClick={() => void initRepo()}>
            {busy ? "initializing…" : "Initialize repository"}
          </button>
        </div>
      )}
      <div style={{ display: "flex", gap: "6px", marginBottom: "10px" }}>
        <input
          className="search"
          placeholder="new worktree name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {branches.length > 0 && (
          <select
            className="search"
            aria-label="Base branch"
            title="Branch to cut the new worktree from"
            value={base}
            onChange={(e) => setBase(e.target.value)}
          >
            <option value="">current HEAD</option>
            {branches.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="primary" disabled={busy} onClick={() => void create()}>
          Add
        </button>
      </div>
      {loading && rows.length === 0 && !error && (
        <SkeletonRows rows={3} label="Loading worktrees" />
      )}
      {!loading && rows.length === 0 && !error && (
        <div className="drawer-empty">No worktrees yet.</div>
      )}
      {rows.map((r, i) => (
        <div key={(r.directory ?? r.name ?? "") + i} className="session-row">
          <div style={{ flex: 1, overflow: "hidden" }}>
            <div className="session-title">{r.name ?? r.directory ?? "(unnamed)"}</div>
            <div className="session-meta">
              {r.branch ?? ""} {r.directory ?? ""}
            </div>
          </div>
          <button
            type="button"
            className="rowicon"
            title={r.directory ? "Start a session in this worktree" : "No directory"}
            disabled={!r.directory || busy}
            onClick={() => void newSession(r.directory)}
          >
            ⇱
          </button>
          <button
            type="button"
            className="rowdel"
            title={r.directory ? "Remove worktree" : "Cannot remove"}
            disabled={!r.directory}
            onClick={() => void remove(r.directory)}
          >
            ×
          </button>
        </div>
      ))}
    </Drawer>
  );
}
