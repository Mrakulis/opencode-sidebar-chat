import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";

interface Props {
  directory?: string;
  onClose(): void;
}

interface SkillRow {
  id: string;
  name: string;
  description?: string;
  path?: string;
}

interface SkillFileResult {
  ok?: boolean;
  path?: string;
  text?: string;
  truncated?: boolean;
}

/**
 * The daemon's skill catalog, with one file readable at a time.
 *
 * Measured on 2.5.1 (`scripts/context-routes-probe.mjs`): a folder skill
 * serves its `SKILL.md` through this route, while extra files on disk answer
 * 404; only files a skill registers itself (the builtin opencode skill's API
 * files, MCP/plugin skills) read back besides the manifest. The drawer says
 * so instead of implying every file in a skill folder is reachable, and the
 * catalog's inline `content` is never forwarded by the host, so nothing here
 * renders a skill the daemon has not listed.
 */
export function SkillsDrawer({ directory, onClose }: Props) {
  const [skills, setSkills] = useState<SkillRow[]>([]);
  const [selectedID, setSelectedID] = useState<string | undefined>(undefined);
  const [filePath, setFilePath] = useState("SKILL.md");
  const [fileText, setFileText] = useState<string | undefined>(undefined);
  const [fileError, setFileError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  /** Sequence guard: only the latest file read may write the panel. */
  const readSeqRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    try {
      const list = await rpc.call<SkillRow[]>("skills.list");
      setSkills(Array.isArray(list) ? list : []);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = skills.find((s) => s.id === selectedID);

  const readFile = async (skillID: string, path: string): Promise<void> => {
    const seq = ++readSeqRef.current;
    setBusy(true);
    setFileError(undefined);
    setFileText(undefined);
    try {
      const res = await rpc.call<SkillFileResult>("skills.file", {
        skillID,
        path,
        ...(directory ? { directory } : {}),
      });
      if (seq !== readSeqRef.current) return;
      if (res?.ok) {
        setFileText(res.text ?? "");
        if (res.truncated) setFileText((t) => `${t ?? ""}\n… (truncated)`);
      } else {
        setFileError(`The daemon has no file "${path}" in this skill.`);
      }
    } catch (e) {
      if (seq !== readSeqRef.current) return;
      setFileError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === readSeqRef.current) setBusy(false);
    }
  };

  return (
    <Drawer
      title="Skills"
      onClose={onClose}
      actions={
        <button type="button" className="chip" onClick={() => void load()}>
          refresh
        </button>
      }
    >
      {error && <div className="shell-error">{error}</div>}
      <div className="usage-hint">
        Folder skills serve their <code>SKILL.md</code> here; extra files read back only where the
        skill registers them with the daemon.
      </div>
      {skills.length === 0 && !error && <div className="drawer-empty">No skills listed.</div>}
      {skills.map((skill) => (
        <div key={skill.id} className="shell-row">
          <div>
            <span className={`chip${skill.id === selectedID ? " on" : ""}`}>{skill.name}</span>{" "}
            <span className="shell-cmd">{skill.id}</span>
          </div>
          {skill.description && <div className="shell-meta">{skill.description}</div>}
          {skill.path && (
            <div className="shell-meta" title={skill.path}>
              {skill.path}
            </div>
          )}
          <div className="settings-actions">
            <button
              type="button"
              className="chip"
              aria-pressed={skill.id === selectedID}
              onClick={() => {
                readSeqRef.current += 1;
                setBusy(false);
                setSelectedID(skill.id);
                setFilePath("SKILL.md");
                setFileText(undefined);
                setFileError(undefined);
              }}
            >
              inspect
            </button>
          </div>
        </div>
      ))}
      {selected && (
        <div className="shell-row">
          <div className="shell-cmd">
            {selected.name} <span className="micro">({selected.id})</span>
          </div>
          <div className="shell-run" style={{ marginTop: 8 }}>
            <input
              className="search shell-input"
              placeholder="file path in this skill, e.g. SKILL.md"
              value={filePath}
              spellCheck={false}
              onChange={(e) => setFilePath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && filePath.trim() && !busy)
                  void readFile(selected.id, filePath.trim());
              }}
            />
            <button
              type="button"
              className="chip primary"
              disabled={busy || !filePath.trim()}
              onClick={() => void readFile(selected.id, filePath.trim())}
            >
              {busy ? "reading…" : "read file"}
            </button>
          </div>
          {fileError && <div className="shell-error">{fileError}</div>}
          {fileText !== undefined && <pre className="shell-output">{fileText}</pre>}
        </div>
      )}
    </Drawer>
  );
}
