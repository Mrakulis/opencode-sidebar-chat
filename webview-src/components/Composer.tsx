import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { filterVisibleModels, groupByProvider, modelKey } from "../lib/models";
import { ComposerPopover, type PopoverItem } from "./ComposerPopover";
import {
  agentMentions,
  skillMentions,
  type AgentMention,
  type SkillMention,
} from "../lib/mentions";
import { truncate } from "../lib/format";
import {
  ATTACH_ACCEPT,
  MAX_ATTACH_BYTES,
  isModelVisibleAttachment,
  isImageAttachment,
  isTextualAttachment,
} from "../lib/attachments";
import { AttachmentChip } from "./AttachmentPreview";
import { PREVIEW_TEXT_MAX_BYTES } from "../../src/attachmentPreview";
import type { PickerModel } from "../lib/models";
import { rpc } from "../lib/rpc";
import { errorMessage } from "../lib/failure";
import { mergeDraft } from "../lib/composerDraft";
import type { FollowUpFile, FollowUpItem } from "../lib/inbox";
import type { InboxReplaceResult } from "../lib/inboxEdit";
import {
  filterSlashEntries,
  mergeSlashCatalog,
  planSlashSubmit,
  type SlashEntry,
  type SlashKind,
} from "../lib/slash";
import type { PermissionMode } from "../../src/protocol";
import { Icon } from "./icons";

interface FileHit {
  path?: string;
  name?: string;
  /** Config reference (attached by root alias) rather than a filesystem path. */
  ref?: boolean;
  /** What an `@` pick means: attach a file, or name an agent/skill. */
  kind?: "file" | "ref" | "agent" | "skill";
}

interface Props {
  disabled: boolean;
  busy: boolean;
  sendKey: "enter" | "ctrlEnter";
  catalogTick?: number;
  builtins?: SlashEntry[];
  /**
   * Prompt staged into the draft. A fresh object each time, so the same text
   * can be staged twice in a row (a plain string would not re-fire the effect);
   * `autoSend` skips the review step.
   */
  prefill?: { text?: string; files?: FollowUpFile[]; autoSend?: boolean };
  onPrefillConsumed?: () => void;
  onSend(
    text: string,
    files?: FollowUpFile[],
    delivery?: "steer" | "queue",
    mentions?: { agents: AgentMention[]; skills: SkillMention[] },
  ): Promise<void> | void;
  inboxEdit?: { item: FollowUpItem; busy: boolean };
  onInboxEditCancel?(): void;
  onSendNext?(): Promise<void> | void;
  onInboxEditSubmit?(
    item: FollowUpItem,
    text: string,
    files: FollowUpFile[],
  ): Promise<InboxReplaceResult>;
  onSendCommand(command: string, args: string): Promise<void> | void;
  onSendSkill(skill: string): Promise<void> | void;
  onStop(): void;
  // selectors moved here from header
  agents: Array<{ id: string; name: string }>;
  connected?: boolean;
  activeAgent?: string;
  /**
   * Bumped by the "Focus Composer" keybinding. A counter rather than a boolean
   * so a second press focuses again even when the field already has the caret.
   */
  focusSignal?: number;
  agentName?: string;
  models: Array<{
    id: string;
    providerID: string;
    name?: string;
    context?: number;
    variants?: Array<{ id: string }>;
  }>;
  hidden: string[];
  favorites: string[];
  defaultKey: string;
  recents: string[];
  activeModel?: { id: string; providerID: string; variant?: string };
  onPickModel(m: { id: string; providerID: string }): Promise<void>;
  onPickVariant(variant: string): Promise<void>;
  onPickAgent(a: string): Promise<void>;
  onToggleFavorite(key: string): void;
  onOpenManager(): void;
  permissionMode?: PermissionMode;
  /** The active session is auto-accepting (the "Allow for session" button). */
  sessionAutoAccepted?: boolean;
  onPickPermissionMode?(mode: PermissionMode): void;
  /** Active session / workspace directory — scopes `@` file search to the working folder. */
  directory?: string;
  /** Compact session health and context summary, integrated into the context row. */
  status?: ReactNode;
}

type Delivery = "steer" | "queue";

const DELIVERY_KEY = "oc2.delivery";

/** Follow-up delivery preference, persisted so it survives reloads. */
function readDelivery(): Delivery {
  try {
    return localStorage.getItem(DELIVERY_KEY) === "queue" ? "queue" : "steer";
  } catch {
    return "steer";
  }
}

export function Composer(props: Props) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [menu, setMenu] = useState<"agent" | "model" | "settings" | "permission" | undefined>(
    undefined,
  );
  const menuRef = useRef<HTMLDivElement | null>(null);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editStashRef = useRef<
    | {
        text: string;
        attachments: Array<{
          id: string;
          name: string;
          mime: string;
          preview: string;
          textPreview: string;
          uri: string;
          description?: string;
          mention?: { start: number; end: number; text: string };
        }>;
        delivery: Delivery;
        selectionStart: number;
        selectionEnd: number;
      }
    | undefined
  >(undefined);
  const loadedInboxEditRef = useRef<string | undefined>(undefined);
  const [attachments, setAttachments] = useState<
    Array<{
      id: string;
      name: string;
      mime: string;
      /** Object URL for a just-staged image; "" for non-images. */
      preview: string;
      /** Best-effort local text for a just-staged text file; "" otherwise. */
      textPreview: string;
      uri: string;
      description?: string;
      mention?: { start: number; end: number; text: string };
    }>
  >([]);
  const [modelFilter, setModelFilter] = useState("");
  const [sendNextBusy, setSendNextBusy] = useState(false);
  // ---- slash / @ popovers ---------------------------------------------------
  const [slashEntries, setSlashEntries] = useState<SlashEntry[]>([]);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashFilter, setSlashFilter] = useState("");
  const [slashKind, setSlashKind] = useState<SlashKind>("all");
  const [slashIndex, setSlashIndex] = useState(0);
  const [atOpen, setAtOpen] = useState(false);
  const [atQuery, setAtQuery] = useState("");
  const [atHits, setAtHits] = useState<FileHit[]>([]);
  const [atIndex, setAtIndex] = useState(0);
  const [atPreview, setAtPreview] = useState<{ path: string; text: string } | undefined>(undefined);
  const [delivery, setDelivery] = useState<Delivery>(readDelivery);
  /** Which section of the session drawer is open, if any. */
  /** Which tab of the model popover is open, if any. */
  const [sheet, setSheet] = useState<"model" | "reasoning" | "permission" | undefined>(undefined);
  const restoreEditStash = useCallback(() => {
    const stash = editStashRef.current;
    if (!stash) return;
    editStashRef.current = undefined;
    setText(stash.text);
    setAttachments(stash.attachments);
    setDelivery(stash.delivery);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(stash.selectionStart, stash.selectionEnd);
    });
  }, []);
  const chooseDelivery = (next: Delivery): void => {
    setDelivery(next);
    try {
      localStorage.setItem(DELIVERY_KEY, next);
    } catch {
      /* storage unavailable — non-fatal */
    }
  };
  const cancelInboxEdit = useCallback(() => {
    if (!props.inboxEdit || props.inboxEdit.busy || !props.onInboxEditSubmit) return;
    restoreEditStash();
    props.onInboxEditCancel?.();
  }, [props.inboxEdit, props.onInboxEditCancel, props.onInboxEditSubmit, restoreEditStash]);

  // Load the V2 command/skill catalog. Re-runs on mount, when the connection
  // flips disabled -> false, and on the catalogTick (command.updated /
  // skill.updated / model.updated). The focus/popover paths below retry while
  // the first successful load has not landed yet.
  const slashLoadingRef = useRef(false);
  const slashLoadedRef = useRef(false);
  const loadSlash = useCallback(async (): Promise<void> => {
    if (props.disabled || slashLoadingRef.current) return;
    slashLoadingRef.current = true;
    try {
      const [cmds, skills] = await Promise.allSettled([
        rpc.call<Array<{ name: string; description?: string }>>("commands.list"),
        rpc.call<Array<{ name: string; description?: string }>>("skills.list"),
      ]);
      // A failed half stays `undefined` (not []), so a transport error keeps
      // the last good rows instead of blanking the popover.
      const cmdsValue = cmds.status === "fulfilled" ? cmds.value : undefined;
      const skillsValue = skills.status === "fulfilled" ? skills.value : undefined;
      if (cmdsValue === undefined && skillsValue === undefined) return; // keep previous
      slashLoadedRef.current = true;
      setSlashEntries((prev) => mergeSlashCatalog(prev, cmdsValue, skillsValue) ?? prev);
    } finally {
      slashLoadingRef.current = false;
    }
  }, [props.disabled]);

  useEffect(() => {
    void loadSlash();
  }, [loadSlash, props.catalogTick]);

  // The daemon's skill scan lands well after skill.updated (measured live:
  // ~1s, versus ~120ms for commands), so one bounded follow-up read catches a
  // skill the immediate refetch raced. A single delayed refetch, not polling.
  const lastTickRef = useRef(props.catalogTick);
  useEffect(() => {
    if (props.catalogTick === lastTickRef.current) return;
    lastTickRef.current = props.catalogTick;
    const t = setTimeout(() => void loadSlash(), 1500);
    return () => clearTimeout(t);
  }, [props.catalogTick, loadSlash]);

  // Opening the popover (or focusing the composer) before the first successful
  // load (cold start, a failed fetch, or a command.updated that raced mount)
  // must not leave a stale or empty server catalog on screen.
  useEffect(() => {
    if (slashOpen && !slashLoadedRef.current) void loadSlash();
  }, [slashOpen, loadSlash]);

  const filteredSlash = useMemo(
    () => filterSlashEntries([...(props.builtins ?? []), ...slashEntries], slashFilter, slashKind),
    [slashEntries, slashFilter, slashKind, props.builtins],
  );

  useEffect(() => setSlashIndex(0), [slashFilter, slashOpen, slashKind]);
  useEffect(() => setAtIndex(0), [atQuery, atOpen]);

  /** Detect a leading `/cmd` (with optional args) or trailing `@query`. */
  const detectTriggers = useCallback((value: string) => {
    const trimmedStart = value.replace(/^\s+/, "");
    // Args after the command token keep the popover open so users can type
    // "/cmd fix the bug" and Enter routes it as a command invocation.
    const slashMatch = /^\/([a-z0-9_-]*)(?:\s+([^\s].*))?$/i.exec(trimmedStart);
    if (slashMatch) {
      setSlashOpen(true);
      setSlashFilter(slashMatch[1] ?? "");
      setAtOpen(false);
      return;
    }
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(value);
    if (atMatch && atMatch[1] !== undefined) {
      setAtOpen(true);
      setAtQuery(atMatch[1]);
      setSlashOpen(false);
      return;
    }
    setSlashOpen(false);
    setAtOpen(false);
  }, []);

  // Fuzzy file lookup for `@` mentions via the V2 fs.find endpoint.
  // Scoped to the active session / workspace directory so `@` targets the
  // folder the user is working in (not the server's global cwd).
  useEffect(() => {
    if (!atOpen) return;
    let cancelled = false;
    const t = setTimeout(() => {
      const params: Record<string, unknown> = { query: atQuery };
      if (props.directory) params.directory = props.directory;
      const filesP = rpc
        .call<Array<Record<string, unknown>>>("files.find", params)
        .catch(() => [] as Array<Record<string, unknown>>);
      // Config references attach by root alias (V2 docs: References). Hidden
      // ones are excluded from interactive selectors.
      const refsP = props.directory
        ? rpc
            .call<Array<Record<string, unknown>>>("references.list", {
              directory: props.directory,
            })
            .catch(() => [] as Array<Record<string, unknown>>)
        : Promise.resolve([] as Array<Record<string, unknown>>);
      void Promise.all([filesP, refsP]).then(([rows, refs]) => {
        if (cancelled) return;
        const q = atQuery.trim().toLowerCase();
        const fileHits: FileHit[] = rows.map((r) => ({
          path: typeof r.path === "string" ? r.path : undefined,
          name: typeof r.name === "string" ? r.name : undefined,
          kind: "file",
        }));
        const refHits: FileHit[] = refs
          .filter(
            (r): r is Record<string, unknown> & { name: string } =>
              r.hidden !== true && typeof r.name === "string",
          )
          .map((r) => ({ name: r.name, ref: true, kind: "ref" as const }))
          .filter((r) => q === "" || r.name.toLowerCase().includes(q));
        // Agents and skills share the `@` picker so a mention is discoverable
        // and typed the same way; the structured range is derived at send time.
        const agentHits: FileHit[] = props.agents
          .filter(
            (a) => q === "" || a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
          )
          .map((a) => ({ name: a.name, kind: "agent" as const }));
        const skillHits: FileHit[] = slashEntries
          .filter((e) => e.kind === "skill")
          .filter((e) => q === "" || e.name.toLowerCase().includes(q))
          .map((e) => ({ name: e.name, kind: "skill" as const }));
        setAtHits([...agentHits, ...skillHits, ...fileHits, ...refHits].slice(0, 12));
      });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [atOpen, atQuery, props.directory, props.agents, slashEntries]);

  // File-content preview of the highlighted mention (debounced), via file.read.
  useEffect(() => {
    if (!atOpen) {
      setAtPreview(undefined);
      return;
    }
    const hit = atHits[atIndex];
    // References are aliases, not filesystem paths — nothing to preview.
    if (hit?.ref) {
      setAtPreview(undefined);
      return;
    }
    const path = hit?.path ?? hit?.name;
    if (!path) {
      setAtPreview(undefined);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void rpc
        .call<string>("file.read", { path })
        .then((text) => {
          // Cap the preview: a huge file must not freeze the webview in <pre>.
          if (!cancelled)
            setAtPreview({
              path,
              text: text.length > 2000 ? text.slice(0, 2000) + "\n…(truncated)" : text,
            });
        })
        .catch(() => {
          if (!cancelled) setAtPreview(undefined);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [atOpen, atIndex, atHits]);

  const submitSlash = useCallback(
    (entry: SlashEntry) => {
      // Everything after the command token is its argument payload. Any alias
      // is accepted as the token too. Names are catalog/builtin data — escape
      // them so metacharacters (dots, dashes, regex syntax) can't break routing
      // or ReDoS the match.
      const safe = [entry.name, ...(entry.aliases ?? [])]
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|");
      const m = new RegExp(`^\\s*/(?:${safe})\\s*([\\s\\S]*)$`, "i").exec(text.trim());
      const rest = (m?.[1] ?? "").trim();
      setText("");
      setSlashOpen(false);
      const plan = planSlashSubmit(entry, rest);
      if (plan.kind === "args") {
        entry.runWithArgs?.(plan.args);
        return;
      }
      if (plan.kind === "run") {
        entry.run?.();
        return;
      }
      if (plan.kind === "skill") void props.onSendSkill(plan.name);
      else void props.onSendCommand(plan.name, plan.args);
    },
    [text, props],
  );

  const applyMention = useCallback(
    (hit: FileHit) => {
      // An agent/skill pick names a subject rather than attaching a file, so the
      // token goes in verbatim; `collectMentions` turns it into a range at send.
      if (hit.kind === "agent" || hit.kind === "skill") {
        const name = hit.name ?? "";
        if (!name) return;
        setText((prev) => prev.replace(/@([^\s@]*)$/, `@${name} `));
        setAtOpen(false);
        return;
      }
      const raw = hit.path ?? hit.name ?? "";
      if (!raw) return;
      // Prefer session-relative paths when the file sits inside the active
      // directory — cleaner prompt and avoids external_directory noise.
      let p = raw;
      const dir = props.directory;
      if (dir && raw.length > dir.length) {
        const normDir = dir.replace(/[\\/]+$/, "");
        const prefix = raw.slice(0, normDir.length);
        const sep = raw[normDir.length];
        if (prefix.toLowerCase() === normDir.toLowerCase() && (sep === "/" || sep === "\\")) {
          p = raw.slice(normDir.length + 1);
        }
      }
      setText((prev) => prev.replace(/@([^\s@]*)$/, `@${p} `));
      setAtOpen(false);
    },
    [props.directory],
  );

  // auto-grow up to ~40vh — no inner scrollbar until capped
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = (): void => {
      el.style.height = "auto";
      const cs = getComputedStyle(el);
      const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
      const max = Math.round(window.innerHeight * 0.4);
      const contentH = el.scrollHeight + border;
      const minH = parseFloat(cs.minHeight) || 0;
      // Single-line / empty content should stay at the CSS min-height
      // to avoid a 1-2px jump on the first keystroke due to border rounding.
      if (contentH <= minH + 1) {
        el.style.height = "";
        el.style.overflowY = "hidden";
        return;
      }
      const capped = contentH > max;
      el.style.height = `${Math.min(contentH, max)}px`;
      el.style.overflowY = capped ? "auto" : "hidden";
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [text]);

  useEffect(() => {
    if (!menu && !sheet) return;
    const close = (e: MouseEvent): void => {
      const target = e.target as Node;
      // don't close if clicking inside composer selectors
      const composer = document.querySelector(".composer-selectors");
      if (composer?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setMenu(undefined);
      setSheet(undefined);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        setMenu(undefined);
        setSheet(undefined);
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu, sheet]);

  // "Focus Composer" arrives as a counter from the host command. Zero is the
  // mount value, so the panel does not grab the caret when it opens.
  useEffect(() => {
    if (!props.focusSignal) return;
    ref.current?.focus();
  }, [props.focusSignal]);

  useEffect(() => {
    if (menu !== "model") setModelFilter("");
  }, [menu]);

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      if (props.inboxEdit?.busy) return;
      const list = Array.from(files as unknown as File[]);
      for (const file of list) {
        const mime = file.type || "";
        const image = isImageAttachment({ mime, name: file.name });
        const fallbackName = image ? "pasted-image.png" : "attachment";
        // V2 only forwards text, directories, and PNG/JPEG/GIF/WebP to the
        // model; PDF/audio/video and other binaries are dropped server-side.
        // Refuse them here instead of letting the user think they were sent.
        if (!isModelVisibleAttachment({ mime, name: file.name })) {
          setError(
            `Not sent to the model (V2 supports text, folders, PNG/JPEG/GIF/WebP): ${file.name || fallbackName}`,
          );
          setTimeout(() => setError(undefined), 5000);
          continue;
        }
        // Bound the upload: 10MB per file (base64 inflates ~4/3; the host rpc
        // caps at ~11MB raw). Revoke the preview URL on every path that
        // doesn't keep the attachment (no host OOM, no leak).
        if (file.size > MAX_ATTACH_BYTES) {
          setError(`File too large (max 10MB): ${file.name || fallbackName}`);
          setTimeout(() => setError(undefined), 4000);
          continue;
        }
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // Object URLs back `<img>` thumbnails only — non-image attachments
        // render as filename chips and need no preview URL.
        const preview = image ? URL.createObjectURL(file) : "";
        // Text files preview instantly from memory (bounded) instead of waiting
        // for the host round trip; the viewer falls back to the RPC otherwise.
        let textPreview = "";
        if (
          !image &&
          isTextualAttachment({ mime, name: file.name }) &&
          file.size <= PREVIEW_TEXT_MAX_BYTES
        ) {
          try {
            textPreview = await file.text();
          } catch {
            textPreview = "";
          }
        }
        setAttachments((a) => [
          ...a,
          { id, name: file.name || fallbackName, mime, preview, textPreview, uri: "" },
        ]);
        try {
          const buf = await file.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          // Chunked conversion avoids megastring thrash on multi-MB files.
          for (let i = 0; i < bytes.length; i += 0x8000)
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          const b64 = btoa(binary);
          const res = await rpc.call<{ uri: string }>("image.save", {
            data: b64,
            name: file.name || fallbackName,
            mime,
          });
          setAttachments((a) => a.map((x) => (x.id === id ? { ...x, uri: res.uri } : x)));
        } catch (e) {
          if (preview) URL.revokeObjectURL(preview);
          setAttachments((a) => a.filter((x) => x.id !== id));
          setError(errorMessage(e));
          setTimeout(() => setError(undefined), 4000);
        }
      }
    },
    [props.inboxEdit?.busy],
  );

  /** Attach a host folder (the daemon reads a non-recursive listing from it). */
  const addFolder = useCallback(async () => {
    if (props.inboxEdit?.busy) return;
    try {
      const picked = await rpc.call<{ uri?: string; name?: string } | undefined>(
        "files.pickFolder",
      );
      const uri = picked?.uri;
      if (!uri) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setAttachments((a) => [
        ...a,
        {
          id,
          name: picked?.name ?? "folder",
          mime: "inode/directory",
          preview: "",
          textPreview: "",
          uri,
        },
      ]);
    } catch (e) {
      setError(errorMessage(e));
      setTimeout(() => setError(undefined), 5000);
    }
  }, [props.inboxEdit?.busy]);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        // kind gate: string items (plain-text pastes) yield no File and
        // must never hijack the paste; file items may be any mime.
        if (it.kind !== "file") continue;
        const f = it.getAsFile();
        if (f) files.push(f);
      }
      if (files.length) {
        e.preventDefault();
        void addFiles(files);
      }
    },
    [addFiles],
  );

  const submit = useCallback(
    async (override?: string) => {
      const value = (override ?? text).trim();
      const files: FollowUpFile[] = attachments
        .filter((a) => a.uri)
        .map((a) => ({
          uri: a.uri,
          name: a.name,
          ...(a.mime ? { mime: a.mime } : {}),
          ...(a.description ? { description: a.description } : {}),
          ...(a.mention ? { mention: a.mention } : {}),
        }));
      const editing = props.inboxEdit?.item;
      if (editing) {
        if ((!value && files.length === 0) || props.inboxEdit?.busy) return;
        if (!props.onInboxEditSubmit) return;
        try {
          const result = await props.onInboxEditSubmit(editing, value, files);
          if (result.ok) {
            restoreEditStash();
            props.onInboxEditCancel?.();
          } else if (result.reason === "original-missing") {
            // The server item is gone. Keep the edited text/files as a normal
            // draft and let App clear the edit banner.
            editStashRef.current = undefined;
            props.onInboxEditCancel?.();
          } else {
            setError(result.message);
            setTimeout(
              () => setError(undefined),
              result.reason === "rollback-uncertain" ? 10000 : 5000,
            );
          }
        } catch (e) {
          setError(errorMessage(e));
          setTimeout(() => setError(undefined), 5000);
        }
        return;
      }
      if (attachments.some((a) => !a.uri)) {
        setError("Wait for the attachment to finish uploading before sending.");
        setTimeout(() => setError(undefined), 4000);
        return;
      }
      // While the agent runs, sends are still allowed — they become steers by
      // default, or queue when the "queued" chip is toggled. Blocking submits
      // here made the steer/queue chip decorative (P1: could not send while busy).
      if (!value && files.length === 0) {
        if (!props.busy && props.onSendNext && !sendNextBusy) {
          setSendNextBusy(true);
          try {
            await props.onSendNext();
          } catch (e) {
            setError(errorMessage(e));
          } finally {
            setSendNextBusy(false);
          }
        }
        return;
      }
      const draftText = text;
      const draftAttachments = attachments;
      setText("");
      setAttachments([]);
      try {
        // Delivery only matters while a run is active — an idle send just starts a
        // turn; the preference is kept for follow-ups during the run.
        //
        // Agent/skill mentions are derived from the FINAL text so an `@agent` or
        // `@skill` token survives typing, deletion and prefill; they used to be
        // forwarded only when editing a queued prompt.
        const skillIds = slashEntries.filter((e) => e.kind === "skill").map((e) => e.name);
        const mentions = {
          agents: agentMentions(
            value,
            props.agents.map((a) => a.name),
          ),
          skills: skillMentions(value, skillIds),
        };
        await props.onSend(
          value,
          files.length ? files : undefined,
          props.busy ? delivery : undefined,
          mentions.agents.length > 0 || mentions.skills.length > 0 ? mentions : undefined,
        );
        for (const x of draftAttachments) {
          if (x.preview) URL.revokeObjectURL(x.preview);
        }
      } catch (e) {
        // The send failed: put the draft (and its attachments) back so a
        // transport error never costs the user their prompt or files.
        setText((current) => (current.length === 0 ? draftText : current));
        setAttachments((current) => (current.length === 0 ? draftAttachments : current));
        setError(errorMessage(e));
        setTimeout(() => setError(undefined), 4000);
      }
    },
    [text, attachments, delivery, props, restoreEditStash],
  );

  // Stage a prompt into the draft. Every path shares this rule (the host's "Ask
  // About Selection", a builtin such as `/web `, and the message "edit" action),
  // so it must never discard a draft the user already typed: the merge rule is
  // the pure, tested `mergeDraft`. The request is consumed immediately so the
  // same text can be staged twice in a row, and the caret is parked at the end
  // so free-form typing continues after the quoted context.
  useEffect(() => {
    const item = props.inboxEdit?.item;
    if (!item || loadedInboxEditRef.current === item.id) return;
    loadedInboxEditRef.current = item.id;
    const el = ref.current;
    editStashRef.current = {
      text,
      attachments,
      delivery,
      selectionStart: el?.selectionStart ?? text.length,
      selectionEnd: el?.selectionEnd ?? text.length,
    };
    setText(item.text);
    setAttachments(
      item.files.map((file, index) => ({
        id: `${item.id}:file:${index}`,
        name: file.name ?? file.uri.split(/[\\/]/).pop() ?? "attachment",
        mime: file.mime ?? "",
        preview:
          file.mime?.startsWith("image/") && file.uri.startsWith("data:image/") ? file.uri : "",
        textPreview: "",
        uri: file.uri,
        ...(file.description ? { description: file.description } : {}),
        ...(file.mention ? { mention: file.mention } : {}),
      })),
    );
    setDelivery("queue");
    setError(undefined);
    requestAnimationFrame(() => {
      const input = ref.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(item.text.length, item.text.length);
    });
  }, [attachments, delivery, props.inboxEdit, text]);

  useEffect(() => {
    if (props.inboxEdit || loadedInboxEditRef.current === undefined) return;
    loadedInboxEditRef.current = undefined;
    editStashRef.current = undefined;
  }, [props.inboxEdit]);

  useEffect(() => {
    const request = props.prefill;
    if (!request) return;
    props.onPrefillConsumed?.();
    const incoming = request.files ?? [];
    if (incoming.length > 0) {
      const stamped = Date.now();
      setAttachments((prev) => [
        ...prev,
        ...incoming.map((f, i) => ({
          id: `${stamped}-${i}-${Math.random().toString(36).slice(2, 8)}`,
          name: f.name ?? "attachment",
          mime: f.mime ?? "",
          preview: f.mime?.startsWith("image/") && f.uri.startsWith("data:image/") ? f.uri : "",
          ...(f.description ? { description: f.description } : {}),
          ...(f.mention ? { mention: f.mention } : {}),
          textPreview: "",
          uri: f.uri,
        })),
      ]);
    }
    const merged = mergeDraft(text, request.text ?? "");
    if (request.autoSend && !props.disabled && merged.trim().length > 0) {
      // Fire-and-forget: send the composed prompt and leave nothing staged.
      void submit(merged);
      return;
    }
    setText(merged);
    requestAnimationFrame(() => {
      const el = ref.current;
      el?.focus();
      const end = el?.value.length ?? 0;
      el?.setSelectionRange(end, end);
    });
  }, [props.prefill]); // eslint-disable-line react-hooks/exhaustive-deps

  // derived for selectors
  const visibleModels = useMemo(
    () => filterVisibleModels(props.models, props.hidden),
    [props.models, props.hidden],
  );
  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return visibleModels;
    return visibleModels.filter(
      (m) =>
        m.providerID.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.name ?? "").toLowerCase().includes(q),
    );
  }, [visibleModels, modelFilter]);
  const groups = useMemo(() => groupByProvider(filteredModels), [filteredModels]);
  const favoriteRows = useMemo(() => {
    const byKey = new Map(props.models.map((m) => [modelKey(m), m] as const));
    return props.favorites.map((k) => byKey.get(k)).filter((m): m is PickerModel => Boolean(m));
  }, [props.models, props.favorites]);
  const recentRows = useMemo(() => {
    const favSet = new Set(props.favorites);
    const byKey = new Map(visibleModels.map((m) => [modelKey(m), m] as const));
    return props.recents
      .filter((k) => !favSet.has(k))
      .map((k) => byKey.get(k))
      .filter((m): m is PickerModel => Boolean(m))
      .slice(0, 4);
  }, [visibleModels, props.recents, props.favorites]);

  const agentLabel = props.agentName ?? props.activeAgent ?? "Plan";
  const activeModelLabel = props.activeModel
    ? (props.models.find(
        (m) => m.id === props.activeModel?.id && m.providerID === props.activeModel?.providerID,
      )?.name ?? props.activeModel.id)
    : "Model";

  const activeModelVariants = useMemo(() => {
    const m = props.models.find(
      (x) => x.id === props.activeModel?.id && x.providerID === props.activeModel?.providerID,
    );
    // filter out synthetic "none" variant — it maps to Default (no reasoning)
    const all = m?.variants ?? [];
    return all.filter((v) => v.id !== "none");
  }, [props.models, props.activeModel]);
  const defaultVariantId = useMemo(() => {
    if (activeModelVariants.length === 0) return undefined;
    const ids = activeModelVariants.map((v) => v.id);
    for (const cand of ["high", "medium", "low", "xhigh", "minimal", "max"])
      if (ids.includes(cand)) return cand;
    return ids[0];
  }, [activeModelVariants]);
  const activeReasoningLevel = props.activeModel?.variant ?? defaultVariantId ?? "Default";
  const activeReasoningLabel =
    activeReasoningLevel === "default" ? "Default" : activeReasoningLevel;
  // The label must show the EFFECTIVE state: a session put into auto-accept via
  // "Allow for session" approves everything without prompting, so displaying a
  // bare "Ask first" there would be misleading.
  const sessionAuto = props.sessionAutoAccepted === true && props.permissionMode !== "autoAllow";
  const activeModelContext = useMemo(() => {
    const m = props.models.find(
      (x) => x.id === props.activeModel?.id && x.providerID === props.activeModel?.providerID,
    );
    return (
      (m as unknown as { context?: number; limit?: { context?: number } })?.context ??
      (m as unknown as { limit?: { context?: number } })?.limit?.context
    );
  }, [props.models, props.activeModel]);
  const hasVariants = activeModelVariants.length > 0;

  const renderModelRow = (m: PickerModel, opts?: { compact?: boolean }) => (
    <button
      key={modelKey(m)}
      type="button"
      className={`menu-item row${props.activeModel?.id === m.id && props.activeModel?.providerID === m.providerID ? " selected" : ""}`}
      title={`${m.name} · ${m.context ? `${Math.round(m.context / 1000)}k ctx` : ""} · ${modelKey(m)}`}
      onClick={() => {
        setSheet(undefined);
        void props.onPickModel({ id: m.id, providerID: m.providerID });
      }}
    >
      <span className="row-label">
        {opts?.compact ? truncate(m.name ?? m.id, 26) : (m.name ?? m.id)}
      </span>
      {props.favorites.includes(modelKey(m)) && (
        <span className="row-provider" title={m.providerID}>
          {m.providerID}
        </span>
      )}
      {props.defaultKey === modelKey(m) && (
        <span className="row-default" title="default">
          ◉
        </span>
      )}
      <span
        role="button"
        tabIndex={0}
        className={`row-star${props.favorites.includes(modelKey(m)) ? " on" : ""}`}
        title={props.favorites.includes(modelKey(m)) ? "Unstar" : "Star"}
        aria-label={props.favorites.includes(modelKey(m)) ? "Unstar" : "Star"}
        onClick={(e) => {
          e.stopPropagation();
          props.onToggleFavorite(modelKey(m));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            props.onToggleFavorite(modelKey(m));
          }
        }}
      >
        {props.favorites.includes(modelKey(m)) ? "★" : "☆"}
      </span>
    </button>
  );

  // ---- composer picker: one shared shell for "/" and "@" ------------------
  const slashItems: PopoverItem[] = filteredSlash.map((entry) => {
    const desc = entry.description ? truncate(entry.description, 44) : undefined;
    return {
      key: `${entry.kind}:${entry.name}`,
      badge: entry.local ? "gui" : entry.kind === "skill" ? "skill" : "cmd",
      badgeClass: `${entry.kind}${entry.local ? " gui" : ""}`,
      name: `/${entry.name}`,
      desc,
      title: `${entry.kind === "skill" ? "Skill" : "Command"} /${entry.name}${desc ? `: ${desc}` : ""}`,
    };
  });
  const atItems: PopoverItem[] = atHits.map((hit, i) => {
    const p = hit.path ?? hit.name ?? "";
    const isSubject = hit.kind === "agent" || hit.kind === "skill";
    return {
      key: `${p}:${i}`,
      badge: hit.kind === "agent" ? "agent" : hit.kind === "skill" ? "skill" : "@",
      badgeClass: hit.kind === "agent" ? "agent" : hit.kind === "skill" ? "skill" : "file",
      name: isSubject ? truncate(p, 30) : truncate(p.split(/[\\/]/).pop() ?? p, 30),
      desc: isSubject ? "" : truncate(p, 40),
      title: p,
    };
  });

  interface PickerView {
    ariaLabel: string;
    head: ReactNode;
    items: PopoverItem[];
    index: number;
    setIndex: (i: number) => void;
    onPick: (i: number) => void;
    onClose: () => void;
    empty: ReactNode;
    hint: string;
    preview?: ReactNode;
  }
  const picker: PickerView | null = slashOpen
    ? {
        ariaLabel: "Commands and skills",
        head: (
          <>
            <span>commands &amp; skills</span>
            <span className="oc2-pop-filters" role="group" aria-label="Filter by type">
              {(["all", "command", "skill", "gui"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`oc2-pop-fchip${slashKind === k ? " on" : ""}`}
                  aria-pressed={slashKind === k}
                  onClick={() => setSlashKind(k)}
                >
                  {k === "all"
                    ? "All"
                    : k === "command"
                      ? "Commands"
                      : k === "skill"
                        ? "Skills"
                        : "GUI"}
                </button>
              ))}
            </span>
          </>
        ),
        items: slashItems,
        index: slashIndex,
        setIndex: setSlashIndex,
        onPick: (i) => {
          const entry = filteredSlash[i];
          if (entry) submitSlash(entry);
        },
        onClose: () => setSlashOpen(false),
        empty: `No matching ${slashKind === "all" ? "entries" : `${slashKind}s`}`,
        hint: "↑↓ navigate · Enter run · Esc close",
      }
    : atOpen
      ? {
          ariaLabel: "File mentions",
          head: "attach a file",
          items: atItems,
          index: atIndex,
          setIndex: setAtIndex,
          onPick: (i) => {
            const hit = atHits[i];
            if (hit) applyMention(hit);
          },
          onClose: () => setAtOpen(false),
          empty: atQuery.trim().length === 0 ? "Type to search files…" : "No matching files",
          hint: "↑↓ navigate · Enter attach · Esc close",
          preview: atPreview ? (
            <div className="oc2-pop-preview" title={atPreview.path}>
              <div className="oc2-pop-preview-head">{atPreview.path}</div>
              <pre>{atPreview.text}</pre>
            </div>
          ) : undefined,
        }
      : null;

  return (
    <>
      <div className={`composer${props.inboxEdit ? " editing-inbox" : ""}`}>
        {props.inboxEdit && (
          <div className="inbox-edit-bar">
            <span>
              Editing queued prompt <code>{props.inboxEdit.item.id}</code>
            </span>
            <button
              type="button"
              className="chip"
              disabled={props.inboxEdit.busy}
              onClick={cancelInboxEdit}
              title="Restore the previous composer draft without changing the queued prompt"
            >
              Cancel edit
            </button>
          </div>
        )}
        {error && <div className="composer-error">{error}</div>}
        {props.inboxEdit && (
          <div className="inbox-edit-note">
            Saving admits the replacement first, then removes the original. Its queue position moves
            to the end.
          </div>
        )}
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((a) => (
              <AttachmentChip
                key={a.id}
                size="md"
                file={{
                  uri: a.uri || undefined,
                  name: a.name,
                  mime: a.mime,
                  preview: a.preview || undefined,
                  textPreview: a.textPreview || undefined,
                }}
                onRemove={() => {
                  if (a.preview) URL.revokeObjectURL(a.preview);
                  setAttachments((prev) => prev.filter((x) => x.id !== a.id));
                }}
              />
            ))}
          </div>
        )}

        <div
          className="composer-input-wrap"
          onDragOver={(e) => {
            if ([...Array.from(e.dataTransfer.types)].includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
          }}
        >
          <textarea
            ref={ref}
            dir="auto"
            rows={1}
            placeholder={
              props.disabled
                ? "Connect to start a session…"
                : props.busy
                  ? "Agent working…"
                  : "Ask anything..."
            }
            disabled={props.disabled}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              detectTriggers(e.target.value);
            }}
            onFocus={() => {
              if (!slashLoadedRef.current) void loadSlash();
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              // Enter while an IME is composing commits the candidate; the
              // browser reports keyCode 229 in some environments.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape" && props.inboxEdit) {
                e.preventDefault();
                cancelInboxEdit();
                return;
              }
              if (picker && picker.items.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  picker.setIndex(Math.min(picker.index + 1, picker.items.length - 1));
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  picker.setIndex(Math.max(picker.index - 1, 0));
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  picker.onPick(picker.index);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  picker.onClose();
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                const allowed =
                  props.inboxEdit || props.sendKey === "enter" || e.ctrlKey || e.metaKey;
                if (!allowed) return;
                e.preventDefault();
                void submit();
              }
            }}
          />
          {picker && (
            <ComposerPopover
              ariaLabel={picker.ariaLabel}
              head={picker.head}
              items={picker.items}
              index={picker.index}
              onHover={picker.setIndex}
              onPick={picker.onPick}
              empty={picker.empty}
              hint={picker.hint}
              preview={picker.preview}
            />
          )}
          <div className="composer-input-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept={ATTACH_ACCEPT}
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) void addFiles(e.target.files);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className="iconbtn"
              title="Attach file (text, code, or a PNG/JPEG/GIF/WebP image)"
              aria-label="Attach file"
              disabled={props.disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="paperclip" />
            </button>
            <button
              type="button"
              className="iconbtn"
              title="Attach folder (non-recursive listing of its contents)"
              aria-label="Attach folder"
              disabled={props.disabled}
              onClick={() => void addFolder()}
            >
              <Icon name="folder" />
            </button>
            <button
              type="button"
              className={`iconbtn${slashOpen ? " active" : ""}`}
              title="Commands & skills (/)"
              disabled={props.disabled}
              onClick={() => {
                setAtOpen(false);
                setSlashFilter("");
                setSlashOpen((v) => !v);
                ref.current?.focus();
              }}
            >
              /
            </button>
            <button
              type="button"
              className={`sendbtn${props.busy && !props.inboxEdit ? " stop" : ""}${
                !props.busy &&
                !props.inboxEdit &&
                ((!text.trim() && attachments.length === 0 && !props.onSendNext) || props.disabled)
                  ? " disabled"
                  : ""
              }`}
              disabled={
                props.disabled ||
                props.inboxEdit?.busy ||
                sendNextBusy ||
                (!props.busy && !text.trim() && attachments.length === 0 && !props.onSendNext)
              }
              onClick={() => (props.busy && !props.inboxEdit ? props.onStop() : void submit())}
              aria-label={
                props.inboxEdit
                  ? "Save queued prompt edit"
                  : props.busy
                    ? "Stop current run"
                    : !text.trim() && attachments.length === 0 && props.onSendNext
                      ? "Send next queued follow-up"
                      : "Send message"
              }
              title={
                props.inboxEdit
                  ? "Save this queued prompt edit"
                  : props.busy
                    ? "Stop the current run"
                    : !text.trim() && attachments.length === 0 && props.onSendNext
                      ? sendNextBusy
                        ? "Sending next queued follow-up…"
                        : "Send the next queued follow-up"
                      : delivery === "queue"
                        ? "Send (queued, runs after the current turn)"
                        : "Send"
              }
            >
              {props.busy && !props.inboxEdit ? (
                <span className="stop-glyph" aria-hidden />
              ) : (
                <Icon name="send" size={16} strokeWidth={2.4} />
              )}
            </button>
          </div>
        </div>

        <div className="composer-selectors" ref={menuRef}>
          <div className="composer-chips">
            {/* Two chips. The agent one is a short menu (two or three rows);
                the model one opens a popover, because its list is the long one
                and needs a search field. The popover is anchored to this row and
                opens upward, so it never covers the transcript. */}
            <div className="picker composer-agent-chip">
              <button
                type="button"
                className="composer-chip"
                title={`Agent: ${agentLabel}`}
                aria-haspopup="menu"
                aria-expanded={menu === "agent"}
                onClick={() => setMenu(menu === "agent" ? undefined : "agent")}
              >
                <span className="chip-label">{agentLabel}</span>
                <span className="chevron" aria-hidden>
                  ▾
                </span>
              </button>
              {menu === "agent" && (
                <div className="menu" role="menu">
                  {props.agents.length === 0 ? (
                    <div className="menu-empty">
                      {props.connected ? "No agents returned by the service" : "Loading agents…"}
                    </div>
                  ) : (
                    props.agents.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={props.activeAgent === a.id}
                        className={`menu-item${props.activeAgent === a.id ? " selected" : ""}`}
                        onClick={() => {
                          setMenu(undefined);
                          void props.onPickAgent(a.id);
                        }}
                      >
                        {a.name}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className="composer-chip composer-chip-model"
              title={`Model: ${activeModelLabel} · reasoning ${activeReasoningLevel}`}
              aria-haspopup="dialog"
              aria-expanded={sheet === "model"}
              onClick={() => setSheet(sheet === "model" ? undefined : "model")}
            >
              <span className="chip-label">{activeModelLabel}</span>
              <span className="chevron" aria-hidden>
                ▾
              </span>
            </button>
            <button
              type="button"
              className="composer-chip composer-chip-reasoning"
              title={`Reasoning: ${activeReasoningLabel}`}
              aria-label={`Reasoning level: ${activeReasoningLabel}`}
              aria-haspopup="dialog"
              aria-expanded={sheet === "reasoning"}
              onClick={() => setSheet(sheet === "reasoning" ? undefined : "reasoning")}
            >
              <span className="chip-label">{activeReasoningLabel}</span>
              <span className="chevron" aria-hidden>
                ▾
              </span>
            </button>

            {sheet && (
              <div className="model-panel" role="dialog" aria-label="Model settings">
                <div className="sheet-tabs" role="tablist" aria-label="Model settings">
                  {(
                    [
                      ["model", "Model"],
                      ["reasoning", "Reasoning"],
                      ["permission", "Permissions"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={sheet === id}
                      className={`sheet-tab${sheet === id ? " on" : ""}`}
                      onClick={() => setSheet(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {sheet === "model" && (
                  <div className="sheet-list">
                    <input
                      className="filter"
                      placeholder="Search models..."
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                      autoFocus
                    />
                    <div className="menu-sep" />
                    {!modelFilter.trim() && favoriteRows.length > 0 && (
                      <>
                        <div className="menu-section">★ favorites</div>
                        {favoriteRows.map((m) => renderModelRow(m))}
                        <div className="menu-sep" />
                      </>
                    )}
                    {!modelFilter.trim() && recentRows.length > 0 && (
                      <>
                        <div className="menu-section">recent</div>
                        {recentRows.map((m) => renderModelRow(m, { compact: true }))}
                        <div className="menu-sep" />
                      </>
                    )}
                    {groups.length === 0 ? (
                      <div className="menu-empty">No matching models</div>
                    ) : (
                      groups.map((g) => (
                        <div key={g.providerID}>
                          <div className="menu-section">{g.providerID}</div>
                          {g.models.map((m) => renderModelRow(m))}
                        </div>
                      ))
                    )}
                    <div className="menu-sep" />
                    <button
                      type="button"
                      className="menu-item manage"
                      onClick={() => {
                        setSheet(undefined);
                        props.onOpenManager();
                      }}
                    >
                      ⚙ Manage models…
                    </button>
                  </div>
                )}

                {sheet === "reasoning" && (
                  <div className="sheet-list" role="radiogroup" aria-label="Reasoning level">
                    <div className="sheet-note">
                      {hasVariants
                        ? `This model offers ${activeModelVariants.length} level${
                            activeModelVariants.length === 1 ? "" : "s"
                          }.`
                        : "This model has no reasoning levels."}
                      {activeModelContext
                        ? ` ${Math.round(activeModelContext / 1000)}k context.`
                        : ""}
                    </div>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!props.activeModel?.variant}
                      className={`menu-item${!props.activeModel?.variant ? " selected" : ""}`}
                      onClick={() => {
                        setSheet(undefined);
                        void props.onPickVariant("");
                      }}
                    >
                      Default{defaultVariantId ? ` (${defaultVariantId})` : ""}
                    </button>
                    {activeModelVariants.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        role="radio"
                        aria-checked={props.activeModel?.variant === v.id}
                        className={`menu-item${props.activeModel?.variant === v.id ? " selected" : ""}`}
                        onClick={() => {
                          setSheet(undefined);
                          void props.onPickVariant(v.id);
                        }}
                      >
                        {v.id}
                      </button>
                    ))}
                  </div>
                )}

                {sheet === "permission" && (
                  <div className="sheet-list" role="radiogroup" aria-label="Permission mode">
                    <div className="sheet-note">
                      {props.permissionMode === "autoAllow"
                        ? "Requests are approved without asking. Tool runs and edits land immediately."
                        : sessionAuto
                          ? "This session approves without asking, set by Allow for session. Choose Ask first to restore prompts."
                          : "Each request waits for your answer."}
                    </div>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.permissionMode !== "autoAllow"}
                      className={`menu-item${props.permissionMode !== "autoAllow" ? " selected" : ""}`}
                      onClick={() => {
                        setSheet(undefined);
                        props.onPickPermissionMode?.("askFirst");
                      }}
                    >
                      Ask first
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.permissionMode === "autoAllow"}
                      className={`menu-item${props.permissionMode === "autoAllow" ? " selected" : ""}`}
                      onClick={() => {
                        setSheet(undefined);
                        props.onPickPermissionMode?.("autoAllow");
                      }}
                    >
                      Auto allow
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <span className="spacer" />

          <div className="composer-actions-right">
            <button
              type="button"
              className="delivery-toggle composer-delivery delivery-seg"
              data-mode={delivery}
              title={
                delivery === "steer"
                  ? "Follow-up delivery: Steer now. Click to switch to Queue later."
                  : "Follow-up delivery: Queue later. Click to switch to Steer now."
              }
              aria-label={
                delivery === "steer"
                  ? "Follow-up delivery: Steer now. Switch to Queue later."
                  : "Follow-up delivery: Queue later. Switch to Steer now."
              }
              onClick={() => chooseDelivery(delivery === "steer" ? "queue" : "steer")}
            >
              <span className="delivery-label">{delivery === "steer" ? "Steer" : "Queue"}</span>
            </button>
            {props.status}
          </div>
        </div>
      </div>
    </>
  );
}
