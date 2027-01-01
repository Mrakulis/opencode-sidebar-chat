import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { createApi } from "./apiAdapter";
import { canonicalizeDirectory, planWorkspaceFile } from "./directory";
import {
  attachmentDir,
  ensurePrivateDir,
  PRIVATE_FILE_MODE,
  pruneAttachmentDir,
} from "./attachmentTemp";
import { launchSubagent } from "./subagentLaunch";
import { composeBtwPrompt } from "./btwPrompt";
import { parseGoalRpcOutput } from "./goalState";
import type { AuxPanelHandles } from "./auxPanels";
import {
  normalizeSideList,
  normalizeSideMetadata,
  normalizeSideThread,
  sideCreateFailure,
  SIDE_THREADS_UNAVAILABLE,
} from "./sideThreads";
import { buildPromptSendInput } from "./promptSend";
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  mediaHashFromUri,
  planAttachmentPreview,
  type AttachmentPreviewResult,
} from "./attachmentPreview";
import { DiffPreviewDocs, type WireFileDiff } from "./diffDocs";
import { pathWithinRoots } from "./hostPaths";
import { WorkingDiffDocs } from "./workingDiffDocs";
import {
  planWorkingChanges,
  resolveChangePath,
  workingChangeTotals,
  workingChangesTitle,
} from "./workingDiffPlan";
import { AgentFileDecorations } from "./fileDecorations";
import { ArtifactPreviewPanel } from "./artifactPanel";
import { automationRows, scheduleRows } from "./automationRows";
import {
  automationCreateFailure,
  automationUpdateFailure,
  buildAutomationCreate,
  buildAutomationUpdate,
} from "./automationUpdate";
import { readProviderDiscovery, validateDiscoveryInput } from "./providerDiscovery";
import { normalizeContextUsage } from "./contextUsage";
import {
  assetCacheDir,
  normalizeSessionAssets,
  parseAssetListParams,
  parseAssetListResponse,
  type SessionAssetRow,
} from "./sessionAssets";
import { openSessionAsset } from "./sessionAssetOpen";
import { composeArtifactHtml } from "./artifactPreview";
import { composeImageDiffHtml, type ImageDiffEntry } from "./imageDiffPreview";
import {
  composeMcpResourceHtml,
  mcpAppFailure,
  normalizeMcpAppCallResult,
  normalizeMcpResourceContent,
} from "./mcpResourcePreview";
import { resolveCli as resolveCliImpl } from "./cli";
import { readGoUsage } from "./goUsage";
import type { ResolvedCli } from "./cli";
import type { OpenCodeController } from "./controller";
import type { ExtensionServer } from "./extensionServer";
import type { CompanionHostSupervisor } from "./companionHost";
import type { AutostartManager } from "./autostartManager";
import { autostartActions, describeAutostart } from "./companionAutostart";
import { readListenConfig, readListenGlobal, writeCompanionPassword } from "./extensionServer";
import { isWeakCompanionPassword, validateCorsEntries } from "./companionSecurity";
import { validateTerminalCommand } from "./terminalCommand";
import {
  mintPairOverHttp,
  mintVoiceOverHttp,
  mintDictationOverHttp,
  drainVoiceOverHttp,
} from "./companionCore";
import { isSettingKey, validateSettingValue } from "./protocol";
import { copyableSelection } from "./selectionText";
import { prefixedApiUrl } from "./serviceCompat";
import type { VcsFileChange } from "./protocol";
import type { InboxMention, InboxReplaceInput, RpcMethod, RpcRequest } from "./protocol";
import {
  MOBILE_APP_RELEASE,
  shouldNotifyMobileRelease,
  type CompanionAutostartInfo,
  type MobileRemindState,
} from "./protocol";
import type { CliUpdateService } from "./cliUpdateService";
import { VoiceService, describeError } from "./voiceService";
import {
  dictatePageUrl,
  voiceCredentialProviders,
  type DictationConfig,
  type VoiceQueueItem,
} from "./voice";
import { lastAssistantText, speakableText } from "./voiceSpeak";
import { buildSpeechBody, parseModelRef, resolveSpeechModel, speechErrorText } from "./speech";
import type { PtyBridge } from "./ptyBridge";
import { pickConfigPath, readConfigForMerge, type ConfigScope } from "./configDoc";
import {
  mergeProviderSettings,
  mergeTopLevelCompaction,
  parseConfigText,
  readModelCapabilities,
  serializeConfig,
  settingsWritePath,
  validateModelCapabilitiesPatch,
  type ModelSettingsPatch,
  type ProviderSettingsPatch,
  type TopLevelCompactionPatch,
} from "./providerConfigWrite";
import { Log } from "./log";

/** `5m`, `30s`, `2h`, `1d`, `250ms`: the TTL vocabulary the daemon accepts. */
function isCacheTtl(value: unknown): value is string {
  return typeof value === "string" && /^\d+(ms|s|m|h|d)$/.test(value);
}

type Handler = (params: Record<string, unknown>) => Promise<unknown>;
/** One named group of the RPC table; the groups are merged below for a single lookup. */
type HandlerMap = Partial<Record<RpcMethod, Handler>>;

/**
 * Delete attachment copies the composer left in the temp folder more than a few
 * days ago. Called once from activation: without it the folder only grows.
 */
export function pruneAttachmentTemp(): Promise<number> {
  return pruneAttachmentDir(attachmentDir());
}

/**
 * Host-side RPC dispatcher: routes webview requests to the api adapter.
 * Params are read defensively — the wire is a trust boundary.
 */
export function createRpcDispatcher(
  controller: OpenCodeController,
  log: Log,
  resolveCli?: () => Promise<ResolvedCli | undefined>,
  storage?: vscode.Memento,
  companion?: ExtensionServer,
  globalStorage?: vscode.Memento,
  supervisor?: CompanionHostSupervisor,
  autostart?: AutostartManager,
  syncServers?: () => Promise<void>,
  cliUpdate?: CliUpdateService,
  pty?: PtyBridge,
  auxPanels?: AuxPanelHandles,
) {
  const api = createApi({
    getClient: () => controller.getClient(),
  });
  const diffPreview = new DiffPreviewDocs();
  const workingDiffDocs = new WorkingDiffDocs();
  const artifactPanel = new ArtifactPreviewPanel();

  /** Roots the host file handlers may read/open without an explicit prompt. */
  const hostPathRoots = (): string[] => {
    const roots = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === "file") roots.add(folder.uri.fsPath);
    }
    const preferred = preferredDirectory();
    if (preferred) roots.add(preferred);
    roots.add(attachmentDir());
    roots.add(assetCacheDir());
    return [...roots];
  };

  /** Modal confirmation that shows the resolved absolute path (SEC-28). */
  const confirmOutsideWorkspace = async (filePath: string, action: string): Promise<boolean> => {
    const choice = await vscode.window.showWarningMessage(
      `OpenCode wants to ${action} a path outside the workspace.`,
      { modal: true, detail: filePath },
      "Continue",
    );
    return choice === "Continue";
  };

  const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
  const IMAGE_MIME_BY_EXT: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    avif: "image/avif",
    ico: "image/x-icon",
  };
  const isImagePath = (filePath: string): boolean => IMAGE_EXT_RE.test(filePath);
  const imageMime = (filePath: string): string => {
    const ext = path.extname(filePath).slice(1).toLowerCase();
    return IMAGE_MIME_BY_EXT[ext] ?? "image/png";
  };
  const IMAGE_DIFF_MAX_BYTES = 8 * 1024 * 1024;
  const readImageSide = async (uri: vscode.Uri): Promise<{ dataUrl?: string; note?: string }> => {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > IMAGE_DIFF_MAX_BYTES) {
        return { note: "Image is too large to preview inline." };
      }
      const mime = imageMime(uri.fsPath);
      return { dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` };
    } catch {
      return {};
    }
  };
  const gitRefUri = (absPath: string, ref: string): vscode.Uri =>
    vscode.Uri.file(absPath).with({ scheme: "git", query: JSON.stringify({ path: absPath, ref }) });

  /** Show an image comparison in the shared read-only preview panel. */
  const showImageDiff = async (
    files: ReadonlyArray<{
      name: string;
      absPath: string;
      status: "added" | "deleted" | "modified";
    }>,
    title: string,
    refs: { leftRef?: string; rightRef?: string } = {},
  ): Promise<boolean> => {
    const leftLabel = refs.leftRef ? `Before (${refs.leftRef})` : "Before (HEAD)";
    const rightLabel = refs.rightRef ? `After (${refs.rightRef})` : "After (working tree)";
    const entries: ImageDiffEntry[] = [];
    for (const file of files) {
      const leftUri =
        file.status === "added" ? undefined : gitRefUri(file.absPath, refs.leftRef ?? "HEAD");
      const rightUri =
        file.status === "deleted"
          ? undefined
          : refs.rightRef
            ? gitRefUri(file.absPath, refs.rightRef)
            : vscode.Uri.file(file.absPath);
      const left = leftUri ? await readImageSide(leftUri) : undefined;
      const right = rightUri ? await readImageSide(rightUri) : undefined;
      const notes = [left?.note, right?.note].filter((n): n is string => typeof n === "string");
      entries.push({
        name: file.name,
        leftLabel,
        rightLabel,
        ...(left?.dataUrl ? { left: left.dataUrl } : {}),
        ...(right?.dataUrl ? { right: right.dataUrl } : {}),
        ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      });
    }
    artifactPanel.show(title, composeImageDiffHtml(entries, title));
    return true;
  };
  const agentFiles = new AgentFileDecorations();

  let activeSessionId: string | undefined;
  /** Which session the webview is currently viewing (for notification routing). */
  const getActiveSessionId = (): string | undefined => activeSessionId;
  /**
   * The transcript selection the webview last reported. The `ui.selection`
   * channel exists only so the contributed context-menu Copy has text to write;
   * it is not state anyone renders, and it is validated again on read because
   * the selection can change between the menu opening and the click.
   */
  let lastSelection = "";
  /** Recent asset rows per session; assets.open still falls back to paging. */
  const assetListCache = new Map<string, { at: number; rows: SessionAssetRow[] }>();
  const getSelectedText = (): string | undefined => copyableSelection(lastSelection);
  /** Serialize config read-merge-write saves so two callers cannot drop one change. */
  let configWriteChain: Promise<void> = Promise.resolve();
  let tempFileSeq = 0;
  const queueConfigWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const run = configWriteChain.then(task, task);
    configWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const configTempPath = (writePath: string): string =>
    `${writePath}.tmp-${process.pid}-${Date.now().toString(36)}-${++tempFileSeq}`;
  /**
   * Sessions the user explicitly marked "Allow for session" in the webview.
   * Mirrored here so background permission toasts can stay silent for requests
   * that are already auto-approved. Webview owns the truth; this is a copy.
   */
  const autoAcceptSessions = new Set<string>();
  const isSessionAutoAccepted = (sessionID: string): boolean => autoAcceptSessions.has(sessionID);

  /** Start-at-login state + the actions that apply, formatted host-side so the
   *  drawer and the tray can never word the same state differently. */
  const autostartInfo = async (): Promise<CompanionAutostartInfo | undefined> => {
    if (!autostart) return undefined;
    const status = await autostart.status();
    return { ...status, label: describeAutostart(status), actions: autostartActions(status) };
  };

  /**
   * The optional voice feature (off by default).
   *
   * Constructed here rather than in `extension.ts` because it needs all three
   * things that meet in this file: the adapter (model catalog and the provider
   * keys the server already holds), the companion (which mints the page's token
   * and serves the page, in-process or detached) and `vscode.env`. The sink is
   * attached later, once a sidebar exists.
   */
  /**
   * One authenticated request against the daemon, for a route the locked client
   * has no method for (2.2.x surfaces the extension reads before taking a bump).
   *
   * `undefined` covers every ordinary miss: not connected, a route this daemon
   * does not serve (a bare 404 on an older build), a timeout, or a body that is
   * not JSON. Callers treat that as "use the fallback" or "not available here",
   * never as an error.
   */
  const daemonCall = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    apiPath: string,
    body?: unknown,
  ): Promise<unknown> => {
    const endpoint = controller.endpoint;
    if (!endpoint) return undefined;
    try {
      const res = await fetch(prefixedApiUrl(endpoint.url, apiPath), {
        method,
        headers: {
          ...(endpoint.headers ?? {}),
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return undefined;
      const text = await res.text();
      return text ? (JSON.parse(text) as unknown) : {};
    } catch {
      return undefined;
    }
  };
  const daemonJson = (apiPath: string): Promise<unknown> => daemonCall("GET", apiPath);

  /**
   * Authenticated daemon request that keeps the HTTP status and body bytes.
   * Used by routes added after the locked client (automation PATCH, session
   * assets, speech/transcription) where 404 vs 503 vs 4xx matters to the UI or
   * the response is binary. Network failure resolves undefined.
   */
  const daemonFetchRaw = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    apiPath: string,
    body?: unknown,
    opts?: { timeoutMs?: number; maxBytes?: number; tooLargeMessage?: string },
  ): Promise<{ status: number; ok: boolean; contentType: string; bytes: Buffer } | undefined> => {
    const endpoint = controller.endpoint;
    if (!endpoint) return undefined;
    const cap = opts?.maxBytes ?? 16 * 1024 * 1024;
    const tooLarge = opts?.tooLargeMessage ?? "The response from the service was too large.";
    let res: Response;
    try {
      res = await fetch(prefixedApiUrl(endpoint.url, apiPath), {
        method,
        headers: {
          ...(endpoint.headers ?? {}),
          accept: "application/json, */*",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 8_000),
      });
    } catch {
      return undefined;
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > cap) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(tooLarge);
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch {
      return undefined;
    }
    if (bytes.byteLength > cap) throw new Error(tooLarge);
    return {
      status: res.status,
      ok: res.ok,
      contentType: res.headers.get("content-type") ?? "",
      bytes,
    };
  };

  /**
   * One authenticated GET answered as raw text. Skill files come back as
   * bytes (`ExperimentalSkillFileOutput` is a `Uint8Array`), and `daemonCall`
   * would try to JSON-parse a markdown body and report it missing.
   */
  const daemonText = async (apiPath: string): Promise<string | undefined> => {
    const endpoint = controller.endpoint;
    if (!endpoint) return undefined;
    try {
      const res = await fetch(prefixedApiUrl(endpoint.url, apiPath), {
        method: "GET",
        headers: { ...(endpoint.headers ?? {}), accept: "text/plain, application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return undefined;
      return await res.text();
    } catch {
      return undefined;
    }
  };

  /**
   * `?location[directory]=...` for a raw daemon call.
   *
   * The generated client nests `location` in the input type, but the server reads
   * a flat LocationRef out of the query string (`location[directory]`), which is
   * the same shape the adapter's own call sites bridge. The directory goes
   * through `canonicalizeDirectory` first: a lowercase win32 drive letter makes
   * the server resolve the wrong location.
   */
  const locationQuery = (p: Record<string, unknown>): string => {
    const dir = optStr(p, "directory");
    if (!dir) return "";
    return `?location%5Bdirectory%5D=${encodeURIComponent(canonicalizeDirectory(dir))}`;
  };

  const voiceBaseUrl = async (): Promise<string | undefined> => {
    if (companion?.url) return companion.url;
    if (!supervisor) return undefined;
    const status = await supervisor.status();
    return status.dialUrls[0]?.url;
  };
  const voiceMint = async (
    session?: Record<string, unknown>,
  ): Promise<{ token: string; ttlMs: number } | undefined> => {
    const cfg = readListenConfig();
    // Global mode runs the companion detached, so the token must be minted in
    // that process or the route could never find it; in-process mints here.
    if (readListenGlobal() && supervisor) return await mintVoiceOverHttp(cfg, session);
    return companion?.mintVoice(session);
  };
  const voiceDrain = async (): Promise<VoiceQueueItem[] | undefined> => {
    const cfg = readListenConfig();
    if (readListenGlobal() && supervisor) return await drainVoiceOverHttp(cfg);
    return companion?.drainVoice();
  };
  const dictationMint = async (
    config: DictationConfig,
  ): Promise<{ token: string; ttlMs: number } | undefined> => {
    const cfg = readListenConfig();
    if (readListenGlobal() && supervisor) return await mintDictationOverHttp(cfg, config);
    return companion?.mintDictation(config);
  };
  const voice = new VoiceService({
    enabled: () =>
      vscode.workspace.getConfiguration("opencode2").get<boolean>("voice.enabled", false),
    preferredModel: () =>
      vscode.workspace.getConfiguration("opencode2").get<string>("voice.model", ""),
    catalogue: async () =>
      (await api.models())
        .map((model) => model.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    credentialedProviders: async () => {
      const { integrations } = await api.providers();
      return voiceCredentialProviders(
        integrations
          .map((row) => {
            const record = row as { id?: unknown; connections?: unknown };
            return {
              id: typeof record.id === "string" ? record.id : "",
              connections: Array.isArray(record.connections)
                ? (record.connections as Array<{ type?: string; method?: string }>)
                : [],
            };
          })
          .filter((integration) => integration.id.length > 0),
      );
    },
    daemonModels: () => api.voiceModels(),
    companionBaseUrl: voiceBaseUrl,
    sessionConfigJson: () =>
      vscode.workspace.getConfiguration("opencode2").get<string>("voice.session", ""),
    mintToken: voiceMint,
    mintDictation: dictationMint,
    dictatePageUrl,
    drain: voiceDrain,
    open: async (url) => {
      // `asExternalUri` first: in a remote or Codespaces window the companion
      // listens on the far side of the port forward, so a raw 127.0.0.1 URL
      // would resolve in the wrong machine's browser.
      let target = vscode.Uri.parse(url);
      try {
        target = await vscode.env.asExternalUri(target);
      } catch (error) {
        log.debug(`voice: asExternalUri failed for the page URL (${describeError(error)})`);
      }
      await vscode.env.openExternal(target);
    },
    log: {
      info: (message) => log.info(message),
      debug: (message) => log.debug(message),
      error: (message, error) => log.error(message, error),
    },
  });

  /** The companion status payload shared by status/update/restart. */
  const companionPayload = async () => {
    const cfg = readListenConfig();
    // Never return the plaintext password to the webview: the drawer only needs
    // to know whether one is set (it never renders the old value). The password
    // is write-only through `companion.update`.
    const { password, ...publicConfig } = cfg;
    const passwordSet = !cfg.generatedPassword && password.length > 0;
    const passwordWeak = !cfg.generatedPassword && isWeakCompanionPassword(password);
    const loopbackTokenActive = cfg.generatedPassword === true;
    const startAtLogin = vscode.workspace
      .getConfiguration("opencode2")
      .get<boolean>("server.startAtLogin", false);
    const info = await autostartInfo();
    if (supervisor) {
      const st = await supervisor.status();
      return {
        config: publicConfig,
        passwordSet,
        passwordWeak,
        loopbackTokenActive,
        url: companion?.url ?? st.dialUrls[0]?.url,
        ...st,
        startAtLogin,
        autostart: info,
        tunnel: cfg.tunnel ?? false,
        // The setting (above) says what the user asked for; this says what the
        // host actually did with it, so a starting/errored tunnel is visible.
        tunnelState: st.tunnel ?? { state: (cfg.tunnel ?? false) ? "starting" : "off" },
      };
    }
    return {
      config: publicConfig,
      passwordSet,
      passwordWeak,
      loopbackTokenActive,
      url: companion?.url,
      running: companion?.isRunning ?? false,
      startAtLogin,
      autostart: info,
      tunnel: cfg.tunnel ?? false,
      tunnelState: companion?.tunnelState ?? { state: (cfg.tunnel ?? false) ? "starting" : "off" },
    };
  };

  const str = (params: Record<string, unknown>, key: string): string => {
    const v = params[key];
    if (typeof v !== "string" || v.length === 0) throw new Error(`rpc: missing '${key}'`);
    return v;
  };
  const optStr = (params: Record<string, unknown>, key: string): string | undefined => {
    const v = params[key];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  /** Optional string-array param (e.g. the directories to scope a list call to). */
  const optStrArr = (params: Record<string, unknown>, key: string): string[] | undefined => {
    const v = params[key];
    if (!Array.isArray(v)) return undefined;
    const rows = v.filter((x): x is string => typeof x === "string" && x.length > 0);
    return rows.length > 0 ? rows : undefined;
  };
  const num = (params: Record<string, unknown>, key: string): number => {
    const v = params[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
    throw new Error(`rpc: missing numeric '${key}'`);
  };
  const optNum = (params: Record<string, unknown>, key: string): number | undefined => {
    const v = params[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
    return undefined;
  };
  const inboxMention = (value: unknown): InboxMention | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    if (
      typeof row.start !== "number" ||
      !Number.isFinite(row.start) ||
      typeof row.end !== "number" ||
      !Number.isFinite(row.end) ||
      typeof row.text !== "string"
    )
      return undefined;
    return { start: row.start, end: row.end, text: row.text };
  };
  const inboxFiles = (value: unknown): InboxReplaceInput["files"] => {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.uri !== "string" || row.uri.length === 0) return [];
      const mention = inboxMention(row.mention);
      return [
        {
          uri: row.uri,
          ...(typeof row.name === "string" ? { name: row.name } : {}),
          ...(typeof row.mime === "string" ? { mime: row.mime } : {}),
          ...(typeof row.description === "string" ? { description: row.description } : {}),
          ...(mention ? { mention } : {}),
        },
      ];
    });
  };
  const inboxAgents = (value: unknown): InboxReplaceInput["agents"] => {
    if (!Array.isArray(value)) return undefined;
    const rows = value.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.name !== "string") return [];
      const mention = inboxMention(row.mention);
      return [{ name: row.name, ...(mention ? { mention } : {}) }];
    });
    return rows.length > 0 ? rows : undefined;
  };
  const inboxSkills = (value: unknown): InboxReplaceInput["skills"] => {
    if (!Array.isArray(value)) return undefined;
    const rows = value.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.id !== "string") return [];
      const mention = inboxMention(row.mention);
      return [{ id: row.id, ...(mention ? { mention } : {}) }];
    });
    return rows.length > 0 ? rows : undefined;
  };
  const plainRecord = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    try {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) return undefined;
      const parsed: unknown = JSON.parse(encoded);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };

  /** Create a 2.7.0 side thread over the raw side route. */
  const createSideThread = async (
    sessionID: string,
    question: string,
  ): Promise<
    | { ok: true; thread: { id: string; title?: string } }
    | { ok: false; unsupported?: true; message: string }
  > => {
    const raw = await daemonFetchRaw(
      "POST",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/side`,
      { question },
      { timeoutMs: 30_000 },
    );
    if (!raw) {
      return {
        ok: false,
        message: "The OpenCode service did not answer. Try again when the connection is back.",
      };
    }
    if (!raw.ok) return sideCreateFailure(raw.status, raw.bytes.toString("utf8"));
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.bytes.toString("utf8"));
    } catch {
      return { ok: false, message: "The daemon returned an unreadable side thread." };
    }
    const thread = normalizeSideThread(parsed);
    if (!thread) {
      return { ok: false, message: "The daemon answered, but not with a side thread." };
    }
    return {
      ok: true,
      thread: { id: thread.id, ...(thread.title ? { title: thread.title } : {}) },
    };
  };

  /** Handlers may register incrementally; unknown methods are reported, not thrown. */
  /** Session lifecycle, active-session tracking and UI state mirrors. */
  const sessionHandlers: HandlerMap = {
    "session.list": (p) => {
      const all = p.allProjects === true;
      // Active sessions unless the archived scope is asked for explicitly. The
      // server only filters when the flag is present, so the default is `false`
      // rather than "omitted" (archiving also rewrites `time.updated`, which
      // would otherwise float an archived row to the top of the list).
      return api.sessionList(all ? undefined : preferredDirectory(), {
        archived: p.archived === true,
      });
    },
    /** Archive or restore a session (archive is durable server state). */
    "session.archive": (p) => api.sessionArchive(str(p, "sessionID"), p.archived === true),
    /**
     * Side threads (OpenCode 2.7.0, `side_threads` flag): persistent follow-up
     * conversations forked from a session's context. A daemon without the routes
     * (or with the flag off) answers 404/403/503, which reads as unavailable,
     * not as an empty list or an error.
     */
    "side.list": async (p) => {
      const sessionID = str(p, "sessionID");
      const raw = await daemonCall(
        "GET",
        `/api/experimental/session/${encodeURIComponent(sessionID)}/side`,
      );
      if (raw === undefined) {
        return { available: false, threads: [], message: SIDE_THREADS_UNAVAILABLE };
      }
      return { available: true, threads: normalizeSideList(raw) };
    },
    /**
     * `/side <question>`: create the thread and open it in its own editor tab,
     * leaving the chat it was asked from untouched. A created thread whose tab
     * cannot open still reports the thread id and the failure message.
     */
    "side.open": async (p) => {
      const sessionID = str(p, "sessionID");
      const question = str(p, "question").trim();
      if (!question) throw new Error("rpc: side thread requires a question");
      const created = await createSideThread(sessionID, question);
      if (!created.ok) return created;
      if (!auxPanels) {
        return {
          ...created,
          opened: false,
          message: "The side thread was created, but editor tabs are not available in this window.",
        };
      }
      const title = created.thread.title?.trim() || question;
      const opened = await auxPanels.openSideThread({
        sessionID: created.thread.id,
        title,
      });
      return {
        ...created,
        opened: opened.ok,
        ...(opened.ok ? {} : { message: opened.message ?? "Could not open the side thread tab." }),
      };
    },
    "panel.openSideThread": async (p) => {
      if (!auxPanels) {
        return { ok: false, message: "Editor tabs are not available in this window." };
      }
      const sessionID = optStr(p, "sessionID") ?? "";
      const title = optStr(p, "title");
      return auxPanels.openSideThread({ sessionID, ...(title ? { title } : {}) });
    },
    "panel.focusMain": async (p) => {
      if (!auxPanels) {
        return { ok: false, message: "Editor tabs are not available in this window." };
      }
      return auxPanels.focusMain({ sessionID: optStr(p, "sessionID") ?? "" });
    },
    "side.metadata": async (p) => {
      const sessionID = str(p, "sessionID");
      const raw = await daemonCall(
        "GET",
        `/api/experimental/session/${encodeURIComponent(sessionID)}/side/metadata`,
      );
      return { metadata: normalizeSideMetadata(raw) };
    },
    /**
     * Goal state (OpenCode 2.7's built-in goal plugin): `POST
     * /api/rpc/opencode.goal/get` answers `{ output: Goal.State | null }`.
     * The route is absent on daemons without the plugin (404 -> undefined),
     * which reads as unavailable rather than an error.
     */
    "goal.get": async (p) => {
      const sessionID = optStr(p, "sessionID") ?? "";
      if (!sessionID) {
        return { available: false, goal: null, message: "Open a session first to read its goal." };
      }
      const raw = await daemonCall("POST", `/api/rpc/opencode.goal/get${locationQuery(p)}`, {
        input: { sessionID },
      });
      if (raw === undefined) {
        return {
          available: false,
          goal: null,
          message:
            "Goal state is not available on this server. /goal needs OpenCode 2.7.0 or newer with the goal plugin.",
        };
      }
      const parsed = parseGoalRpcOutput(raw);
      if (!parsed) {
        return {
          available: false,
          goal: null,
          message: "The server returned an unreadable goal state.",
        };
      }
      return { available: true, goal: parsed.goal };
    },
    /** Server-side session search + cursor pagination. */
    "session.search": (p) => {
      const dir = optStr(p, "directory") ?? preferredDirectory();
      const limit = optNum(p, "limit");
      return api.sessionSearch({
        ...(dir ? { directory: canonicalizeDirectory(dir) } : {}),
        ...(optStr(p, "search") ? { search: optStr(p, "search") } : {}),
        ...(limit ? { limit } : {}),
        ...(optStr(p, "cursor") ? { cursor: optStr(p, "cursor") } : {}),
        ...(p.order === "asc" || p.order === "desc" ? { order: p.order } : {}),
        ...(p.archived === true ? { archived: true } : { archived: false }),
      });
    },
    "session.create": (p) => {
      const model = p.model as { id?: unknown; providerID?: unknown } | undefined;
      const parsed =
        typeof model?.id === "string" && typeof model?.providerID === "string"
          ? { id: model.id, providerID: model.providerID }
          : undefined;
      const directory = optStr(p, "directory") ?? preferredDirectory();
      return api.sessionCreate({
        title: optStr(p, "title"),
        agent: optStr(p, "agent"),
        ...(directory ? { directory: canonicalizeDirectory(directory) } : {}),
        ...(parsed ? { model: parsed } : {}),
        // Child sessions: the subagent launch passes the parent it hangs off.
        ...(optStr(p, "parentID") ? { parentID: optStr(p, "parentID") } : {}),
      });
    },
    "session.remove": (p) => api.sessionRemove(str(p, "sessionID")),
    "session.rename": (p) => api.sessionRename(str(p, "sessionID"), str(p, "title")),
    /** A session's own permission ruleset (read). */
    "session.permissions": (p) => api.sessionPermissions(str(p, "sessionID")),
    /** Replace a session's permission ruleset (write). */
    "session.permissions.set": (p) => {
      const raw = p.rules;
      if (!Array.isArray(raw)) throw new Error("rpc: 'rules' must be an array");
      const rules = raw.flatMap((r) => {
        const row = r as { action?: unknown; resource?: unknown; effect?: unknown };
        if (typeof row.action !== "string" || row.resource === undefined) return [];
        const action = row.action.trim();
        const resource = String(row.resource).trim();
        if (action.length === 0 || resource.length === 0) return [];
        const effect =
          row.effect === "allow" || row.effect === "deny" || row.effect === "ask"
            ? row.effect
            : "ask";
        return [{ action, resource, effect }];
      });
      return api.sessionSetPermissions(str(p, "sessionID"), rules);
    },
    // `before` forks at a message boundary; without it the fork starts at the
    // end, which is what the plain Fork action does.
    "session.fork": (p) => api.fork(str(p, "sessionID"), optStr(p, "before")),
    "sessions.active": () => api.sessionActive(),
    "session.view": (p) => api.sessionView(str(p, "sessionID"), num(p, "idle")),
    "session.stats": (p) => {
      const project = optStr(p, "project");
      const from = optNum(p, "from");
      const to = optNum(p, "to");
      const timezone = optStr(p, "timezone");
      const hasRange = from !== undefined || to !== undefined || timezone !== undefined;
      if (project || hasRange) {
        return api.sessionStats({
          ...(project ? { project } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(timezone ? { timezone } : {}),
        });
      }
      return api.sessionStats(undefined);
    },
    "transcript.copy": (p) => {
      const text = str(p, "markdown");
      return Promise.resolve(vscode.env.clipboard.writeText(text));
    },
    "ui.selection": (p) => {
      // An empty string is meaningful: clearing the selection must clear the
      // host copy too, or Copy keeps writing the old text.
      if (typeof p.text !== "string") throw new Error("rpc: missing 'text'");
      lastSelection = p.text;
      return Promise.resolve();
    },
    "ui.activeSession": (p) => {
      const id = optStr(p, "id");
      activeSessionId = id;
      // Persist for restore-after-reload (webview reconnects to the same session).
      if (id) void storage?.update("lastSession", id);
      log.debug(`active session reported: ${id ?? "(none)"}`);
      return Promise.resolve();
    },
    "ui.agentFiles": (p) => {
      // The webview owns turn attribution (it holds the edit tool parts); the
      // host only needs the resulting paths to badge the Explorer. Resolve them
      // exactly as the changes view does, so a relative tool path lands on the
      // file the server reports. An empty or unusable list clears every badge,
      // which is what happens when a turn made no edits.
      const raw = p.files;
      const dir = preferredDirectory() ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const out: string[] = [];
      if (Array.isArray(raw) && dir) {
        for (const file of raw) {
          if (typeof file === "string" && file.trim())
            out.push(resolveChangePath(dir, file.trim()));
        }
      }
      agentFiles.setFiles(out);
      return Promise.resolve();
    },
    "ui.autoAcceptSessions": (p) => {
      // Full replace: the webview sends the authoritative set on every change
      // (and on reconnect), so stale ids cannot linger here.
      const ids = Array.isArray(p.ids)
        ? p.ids.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [];
      autoAcceptSessions.clear();
      for (const id of ids) autoAcceptSessions.add(id);
      log.debug(`auto-accept sessions reported: ${ids.length}`);
      return Promise.resolve();
    },
    "ui.lastModel": () =>
      Promise.resolve(storage?.get<{ id: string; providerID: string } | undefined>("lastModel")),
    "ui.lastModel.set": (p) => {
      const id = str(p, "id");
      const providerID = str(p, "providerID");
      void storage?.update("lastModel", { id, providerID });
      return Promise.resolve();
    },
  };

  /** Conversation: messages, prompts, models, agents, permissions, references. */
  const conversationHandlers: HandlerMap = {
    "messages.list": (p) => api.messages(str(p, "sessionID")),
    "prompt.send": (p) => api.prompt(buildPromptSendInput(p)),
    "prompt.interrupt": async (p) => {
      const sessionID = str(p, "sessionID");
      await api.interrupt(sessionID);
      // Wait for the run to fully settle so the answer the user sends next
      // starts a clean new turn instead of inheriting the interrupted step.
      // `session.wait` throws when there is nothing left to wait for — that's
      // fine; the interrupt already did its job.
      await api.sessionWait(sessionID).catch(() => {});
    },
    // Move running work out of the way without aborting it. The server decides
    // what is backgroundable (a running job blocking this session) and answers
    // 204 either way, so there is no state to set here: what moved is reported
    // back through a synthetic message in the conversation.
    "session.background": (p) => api.background(str(p, "sessionID")),
    "session.compact": (p) => api.compact(str(p, "sessionID")),
    "models.list": () => api.models(),
    "agents.list": () => api.agents(),
    "model.switch": (p) => {
      const model = p.model as
        { id?: unknown; providerID?: unknown; variant?: unknown } | undefined;
      if (typeof model?.id !== "string" || typeof model?.providerID !== "string") {
        throw new Error("rpc: missing 'model.id'/'model.providerID'");
      }
      const variant =
        typeof model.variant === "string" && model.variant.length > 0 ? model.variant : undefined;
      return api.switchModel(str(p, "sessionID"), {
        id: model.id,
        providerID: model.providerID,
        ...(variant ? { variant } : {}),
      });
    },
    "agent.switch": (p) => api.switchAgent(str(p, "sessionID"), str(p, "agent")),
    "permissions.pending": (p) => api.pendingPermissions(optStrArr(p, "directories")),
    "permission.reply": (p) => {
      const reply = p.reply;
      if (reply !== "once" && reply !== "always" && reply !== "reject") {
        throw new Error("rpc: 'reply' must be once, always or reject");
      }
      return api.replyPermission(
        str(p, "sessionID"),
        str(p, "requestID"),
        reply,
        // Optional reject feedback (V2 PermissionReply.message).
        optStr(p, "message"),
      );
    },
    "files.find": (p) => {
      const dir = optStr(p, "directory");
      return api.findFiles(str(p, "query"), dir ? canonicalizeDirectory(dir) : undefined);
    },
    "references.list": (p) => {
      const dir = optStr(p, "directory");
      return api.referenceList(dir ? canonicalizeDirectory(dir) : undefined);
    },
  };

  /** Service lifecycle, CLI currency, plans, files, forms, export/import, inbox, instructions, providers, web search. */
  const serviceHandlers: HandlerMap = {
    "service.restart": () => controller.restart({ force: true }),
    /**
     * The real restart: stop the registered service, then spawn the freshly
     * resolved binary. `service.restart` reattaches to the daemon already
     * running, so an updated CLI was never picked up from the menu.
     *
     * A live run dies with the daemon, and the menu entry has no way to know
     * that, so ask here instead of silently ending an agent turn.
     */
    "service.restartDaemon": async (): Promise<{ restarted: boolean; detail?: string }> => {
      const busy = await api.sessionActive().then(
        (ids) => ids.length,
        () => 0,
      );
      if (busy > 0) {
        const choice = await vscode.window.showWarningMessage(
          `Restart the background service? ${busy} session${
            busy === 1 ? " is" : "s are"
          } running, and restarting stops ${busy === 1 ? "it" : "them"}.`,
          { modal: true },
          "Restart",
        );
        if (choice !== "Restart") return { restarted: false, detail: "cancelled" };
      }
      return controller.restartDaemon();
    },
    "cli.start": async () => {
      // Any resolved CLI is fine: `resolveCli` prefers the released `opencode`
      // and only falls back to the pre-GA `opencode2` binary. This used to
      // demand `opencode2` by name, which rejected the released one.
      const cli = await resolveCliImpl(log);
      if (!cli) {
        // Seed the missing/unsupported state so the sidebar offers the install
        // button instead of only showing an error string.
        void cliUpdate?.probePresence();
        throw new Error(
          "OpenCode CLI not found. Use the Install button in the sidebar, run 'OpenCode: Install CLI', or set opencode2.cliPath",
        );
      }
      await controller.connect(undefined, { force: true });
      return true;
    },
    // Bespoke plan-checklist support (local file; no V2 server contract).
    "plan.read": async () => {
      const base = preferredDirectory() ?? process.cwd();
      const candidates = [
        path.join(base, "implementation_plan.md"),
        path.join(base, ".opencode", "implementation_plan.md"),
      ];
      for (const p of candidates) {
        try {
          const content = await fs.promises.readFile(p, "utf8");
          return { path: p, content };
        } catch {
          /* try the next candidate */
        }
      }
      return { path: undefined, content: undefined };
    },
    "plan.save": async (p) => {
      const content = str(p, "content");
      const base = preferredDirectory() ?? process.cwd();
      const plan = planWorkspaceFile(base, p.path);
      if (!plan.ok || plan.path === undefined) {
        throw new Error(`rpc: plan.save ${plan.error ?? "invalid path"}`);
      }
      await fs.promises.writeFile(plan.path, content, "utf8");
      return true;
    },
    "file.read": (p) => {
      const filePath = str(p, "path");
      if (path.isAbsolute(filePath)) {
        if (!pathWithinRoots(filePath, hostPathRoots())) {
          throw new Error("rpc: refusing to read a path outside the workspace");
        }
      } else {
        const normalized = path.normalize(filePath);
        if (
          normalized === ".." ||
          normalized.startsWith(`..${path.sep}`) ||
          path.isAbsolute(normalized)
        ) {
          throw new Error("rpc: refusing to read a path outside the workspace");
        }
      }
      return api.fileRead(filePath);
    },
    "commands.list": () => api.commands(),
    "skills.list": () => api.skills(),
    /**
     * One file of one skill by its path relative to the skill folder
     * (2.4.2). Measured on 2.5.1: a disk skill serves only its `SKILL.md`
     * (extra files on disk answer 404); registered virtual files (the
     * builtin opencode skill's API files) are served besides it. The path
     * must be a safe relative path: no absolute form, no `..` segment, no
     * backslash, so the webview cannot address anything outside the skill.
     */
    "skills.file": async (p) => {
      const skillID = str(p, "skillID");
      const filePath = str(p, "path");
      const segments = filePath.split("/");
      const safe =
        segments.length > 0 &&
        segments.every((s) => s !== "" && s !== "." && s !== "..") &&
        !filePath.includes("\\") &&
        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(filePath);
      if (!safe) throw new Error("rpc: skill file path must be relative to the skill folder");
      const encoded = segments.map((s) => encodeURIComponent(s)).join("/");
      const text = await daemonText(
        `/api/experimental/skill/${encodeURIComponent(skillID)}/file/${encoded}${locationQuery(p)}`,
      );
      if (text === undefined) return { ok: false, path: filePath, text: "", truncated: false };
      const MAX = 200_000;
      return {
        ok: true,
        path: filePath,
        text: text.slice(0, MAX),
        truncated: text.length > MAX,
      };
    },
    // CLI currency: the header indicator drives this.
    "cli.update": async () => {
      if (!cliUpdate) throw new Error("rpc: CLI updates are unavailable in this window");
      // Fire-and-forget: `npm install -g` can take minutes and must not sit
      // inside the webview's 30s RPC timeout (the reason a click used to end
      // in "rpc cli.update timed out" while the install kept running). Progress
      // and the final `result` reach the webview through the `cliUpdate` push
      // channel instead. The synchronous answer here is the kick-off state.
      void cliUpdate.update();
      return cliUpdate.state;
    },
    // OpenCode Go subscription windows. The daemon answers these itself from
    // 2.2.0 (`/api/experimental/usage/limits`), which is tried first so nothing
    // leaves the machine; an older daemon answers 404 and the account endpoint
    // is read directly instead (see src/goUsage.ts). The console session for
    // that fallback comes from the daemon, because a signed-in user has no API
    // key at all; the stored key is the last resort. `kind: "none"` means no Go
    // account anywhere and costs no network call.
    "usage.go": (p) =>
      readGoUsage({
        force: p.force === true,
        log,
        session: () => api.consoleAccessToken(),
        storedKey: () => api.goKeyFromStore(),
        limits: () => daemonJson("/api/experimental/usage/limits"),
      }),
    /**
     * Where this session's context went (2.4.6 `context/usage`), the first
     * route that can say so: per-bucket composition, per-step tokens, the
     * window and cache state. Measured on 2.5.1 to answer a bare object; the
     * normalizer also accepts a wrapped one and drops prompt text. No
     * `context/raw` call: the buckets already itemize the same parts, and raw
     * would pull prompt text into the webview for a finer grain of the same
     * accounting. An older daemon 404s, which reads as unavailable.
     */
    "session.context": async (p) => {
      const sessionID = str(p, "sessionID");
      const raw = await daemonCall(
        "GET",
        `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`,
      );
      const usage = normalizeContextUsage(raw);
      return { available: usage !== undefined, usage: usage ?? null };
    },
    /**
     * Scheduled work as the daemon reports it: automations (2.3.1+) or, on an
     * older build, schedules (2.2.1-2.3.0).
     *
     * **2.3.1 removed the six schedule routes and replaced them with the
     * automation set**, which is why this tries automations first: a daemon from
     * 2.3.1 on answers `/api/experimental/automation` and 404s the old path,
     * while a 2.2.x daemon does the reverse. The two shapes differ (`trigger` vs
     * `when`, `lastRunAt` vs `lastFiredAt`), so both are normalised in
     * `src/automationRows.ts` and the panel renders one row type.
     *
     * A daemon that serves neither answers a bare 404 for both, which becomes
     * `available: false` rather than an error. `kind` says which family answered,
     * so the panel names the command that actually creates one.
     *
     * Creation stays with the daemon's own command (`/automation`, or
     * `/schedule` on an older build): a trigger is a whole vocabulary (at/every/
     * cron/event plus a timezone) and a half-form would write automations nobody
     * can predict.
     */
    "schedules.list": async (p) => {
      const sessionID = optStr(p, "sessionID");
      const query = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : "";
      const automation = await daemonCall("GET", `/api/experimental/automation${query}`);
      if (automation !== undefined) {
        return { available: true, kind: "automation", rows: automationRows(automation) };
      }
      const schedule = await daemonCall("GET", `/api/experimental/schedule${query}`);
      if (schedule !== undefined) {
        return { available: true, kind: "schedule", rows: scheduleRows(schedule) };
      }
      return { available: false, rows: [] };
    },
    /**
     * Create an automation (2.3.1+ `POST /api/experimental/automation`). The
     * schedule family that 2.3.1 removed had its own create shape; this form
     * speaks only the current automation vocabulary, and an older daemon answers
     * "Creating automations needs OpenCode 2.3.1 or newer."
     */
    "schedules.create": async (p) => {
      const input = buildAutomationCreate(p);
      const raw = await daemonFetchRaw("POST", "/api/experimental/automation", input, {
        timeoutMs: 15_000,
      });
      if (!raw) return { ok: false, message: "The service did not answer." };
      if (!raw.ok) return automationCreateFailure(raw.status, raw.bytes.toString("utf8"));
      let id: string | undefined;
      try {
        const parsed = JSON.parse(raw.bytes.toString("utf8")) as unknown;
        const row =
          parsed && typeof parsed === "object"
            ? ((parsed as { data?: unknown }).data ?? parsed)
            : undefined;
        if (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string") {
          id = (row as { id: string }).id;
        }
      } catch {
        /* the row is optional; a 2xx means it was created */
      }
      return { ok: true, ...(id ? { id } : {}) };
    },
    "schedules.set": async (p) => {
      const id = str(p, "id");
      const action = optStr(p, "action");
      if (action !== "pause" && action !== "resume") {
        throw new Error("rpc: 'action' must be pause or resume");
      }
      // Same fallback order as the list, so the family that answered the list is
      // the family that answers the write. A miss on both is a real refusal.
      for (const family of ["automation", "schedule"] as const) {
        const res = await daemonCall(
          "POST",
          `/api/experimental/${family}/${encodeURIComponent(id)}/${action}`,
        );
        if (res !== undefined) return { ok: true };
      }
      return { ok: false };
    },
    "schedules.remove": async (p) => {
      const id = str(p, "id");
      for (const family of ["automation", "schedule"] as const) {
        const res = await daemonCall(
          "DELETE",
          `/api/experimental/${family}/${encodeURIComponent(id)}`,
        );
        if (res !== undefined) return { ok: true };
      }
      return { ok: false };
    },
    /**
     * Run an automation now (2.4.5). Automations only: the schedule family
     * never had a run route, so there is no fallback to try. A run counts as
     * a normal run and does not move the schedule (measured on 2.5.1: answers
     * the updated automation row).
     */
    "schedules.run": async (p) => {
      const id = str(p, "id");
      const res = await daemonCall(
        "POST",
        `/api/experimental/automation/${encodeURIComponent(id)}/run`,
      );
      return { ok: res !== undefined };
    },
    /**
     * Edit an automation in place (2.6.0): name, timeout, trigger, action,
     * expiry and state. Timeout is a positive duration string or false to
     * clear; prompt actions reject it server-side, and the drawer hides that
     * field for them.
     */
    "schedules.update": async (p) => {
      const update = buildAutomationUpdate(p);
      const raw = await daemonFetchRaw(
        "PATCH",
        `/api/experimental/automation/${encodeURIComponent(update.id)}`,
        update.patch,
        { timeoutMs: 15_000 },
      );
      if (!raw) return { ok: false, message: "The service did not answer." };
      if (raw.ok) return { ok: true };
      return automationUpdateFailure(raw.status, raw.bytes.toString("utf8"));
    },
    /**
     * Background jobs the daemon knows about (2.2.6's `/api/experimental/job`).
     *
     * This is the only route that can *list* work rather than stream its events,
     * and the locked client has no method for it, so it is one authenticated GET.
     * Rows are reduced to what the shell panel shows. A daemon without the route
     * answers a bare 404, which becomes an empty list: the feed's event-driven
     * rows stay the normal display, and this only fills the gap a reconnect or a
     * backgrounded command leaves.
     */
    /**
     * Static artifacts (2.2.4, opt-in via `experimental.artifacts`).
     *
     * The host fetches with its own credentials: `artifacts.get` answers
     * `{ info, files }` where `files` is a text map, so nothing about the
     * daemon's auth reaches a renderer. The preview is composed here and shown in
     * a core-API webview panel with scripts disabled; an artifact with no HTML
     * (a `server-code`, `sqlite` or `durable-objects` provider, which is a running
     * program rather than a document) is handed to a browser instead of guessed at.
     *
     * Live-probed 2026-12-16 on the 2.5.1 daemon: the plural routes answer
     * (403 "Artifacts are disabled" with the flag off, 400 for a malformed id),
     * while the singular paths answer 404. The whole surface is behind an
     * opt-in flag, so "no rows" is the normal answer on a default daemon.
     */
    "artifacts.list": async (p) => {
      const raw = await daemonCall("GET", `/api/experimental/artifacts${locationQuery(p)}`);
      if (raw === undefined) return { available: false, rows: [] };
      const rows: unknown[] = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown } | undefined)?.data)
          ? (raw as { data: unknown[] }).data
          : [];
      return {
        available: true,
        rows: rows.flatMap((row) => {
          const r = (row ?? {}) as Record<string, unknown>;
          const id = typeof r.id === "string" ? r.id : "";
          if (!id) return [];
          return [
            {
              id,
              ...(typeof r.title === "string" ? { title: r.title } : {}),
              ...(typeof r.provider === "string" ? { provider: r.provider } : {}),
              ...(typeof r.sessionID === "string" ? { sessionID: r.sessionID } : {}),
              ...(typeof r.url === "string" ? { url: r.url } : {}),
              ...(typeof r.entry === "string" ? { entry: r.entry } : {}),
            },
          ];
        }),
      };
    },
    "artifacts.preview": async (p) => {
      const id = str(p, "artifactID");
      const raw = await daemonCall(
        "GET",
        `/api/experimental/artifacts/${encodeURIComponent(id)}${locationQuery(p)}`,
      );
      if (raw === undefined) return { opened: false, reason: "not-available" };
      const data = ((raw as { data?: unknown }).data ?? raw) as {
        info?: unknown;
        files?: unknown;
      };
      const info = (data.info ?? {}) as Record<string, unknown>;
      const files: Record<string, string> = {};
      const map = data.files;
      if (map && typeof map === "object" && !Array.isArray(map)) {
        for (const [path, text] of Object.entries(map as Record<string, unknown>)) {
          if (typeof text === "string") files[path] = text;
        }
      }
      const title = typeof info.title === "string" ? info.title : `artifact ${id}`;
      const doc = composeArtifactHtml(
        files,
        typeof info.entry === "string" ? info.entry : "index.html",
        title,
      );
      if (!doc.html) {
        const url = typeof info.url === "string" ? info.url : undefined;
        if (url) {
          const parsed = vscode.Uri.parse(url, true);
          if (parsed.scheme !== "http" && parsed.scheme !== "https") {
            return { opened: false, reason: "unsupported-url" };
          }
          await vscode.env.openExternal(parsed);
          return { opened: "external", reason: "no-html" };
        }
        return { opened: false, reason: doc.fileCount === 0 ? "no-files" : "no-html" };
      }
      artifactPanel.show(`Artifact: ${title}`, doc.html);
      return {
        opened: "preview",
        entry: doc.entry,
        files: doc.fileCount,
        inlined: doc.inlined,
        missing: doc.missing,
      };
    },
    "artifacts.openExternal": async (p) => {
      const parsed = vscode.Uri.parse(str(p, "url"), true);
      if (parsed.scheme !== "http" && parsed.scheme !== "https") {
        throw new Error("rpc: only http(s) artifact urls can be opened");
      }
      await vscode.env.openExternal(parsed);
      return true;
    },
    "assets.list": async (p) => {
      const params = parseAssetListParams(p);
      const query = new URLSearchParams({ counts: "true" });
      if (params.type) query.set("type", params.type);
      if (params.source) query.set("source", params.source);
      if (params.limit !== undefined) query.set("limit", String(params.limit));
      if (params.cursor) query.set("cursor", params.cursor);
      const apiPath = `/api/experimental/session/${encodeURIComponent(params.sessionID)}/asset?${query.toString()}`;
      const raw = await daemonFetchRaw("GET", apiPath, undefined, { timeoutMs: 15_000 });
      if (!raw) {
        return {
          available: false,
          reason: "unreachable",
          message: "The OpenCode service did not answer.",
        };
      }
      const result = parseAssetListResponse(raw.status, raw.bytes.toString("utf8"));
      if (result.available) {
        assetListCache.set(params.sessionID, { at: Date.now(), rows: result.rows });
      }
      return result;
    },
    "assets.open": async (p) => {
      const sessionID = str(p, "sessionID");
      const assetID = str(p, "assetID");
      const findAsset = async (): Promise<SessionAssetRow | undefined> => {
        const cached = assetListCache.get(sessionID);
        const hit = cached?.rows.find((row) => row.id === assetID);
        if (hit) return hit;
        let cursor: string | undefined;
        for (let page = 0; page < 50; page += 1) {
          const query = new URLSearchParams({ counts: "true", limit: "100" });
          if (cursor) query.set("cursor", cursor);
          const raw = await daemonFetchRaw(
            "GET",
            `/api/experimental/session/${encodeURIComponent(sessionID)}/asset?${query.toString()}`,
            undefined,
            { timeoutMs: 15_000 },
          );
          if (!raw) {
            throw new Error(
              "The OpenCode service did not answer while reading this session's assets.",
            );
          }
          if (!raw.ok) {
            let message: string | undefined;
            try {
              const body = JSON.parse(raw.bytes.toString("utf8")) as { message?: unknown };
              if (typeof body.message === "string" && body.message.trim())
                message = body.message.trim();
            } catch {
              /* plain or empty error body */
            }
            throw new Error(
              message ??
                `The daemon answered HTTP ${raw.status} while reading this session's assets.`,
            );
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.bytes.toString("utf8"));
          } catch {
            throw new Error("The daemon returned an unreadable session asset list.");
          }
          const normalized = normalizeSessionAssets(parsed);
          const found = normalized.rows.find((row) => row.id === assetID);
          if (found) return found;
          if (!normalized.cursor) break;
          cursor = normalized.cursor;
        }
        return undefined;
      };
      return openSessionAsset(
        { sessionID, assetID },
        {
          findAsset: async () => findAsset(),
          cacheDir: () => assetCacheDir(),
          exists: async (filePath) => {
            try {
              return (await fs.promises.stat(filePath)).isFile();
            } catch {
              return false;
            }
          },
          downloadBlob: async (row, dest) => {
            try {
              const endpoint = controller.endpoint;
              if (!endpoint) {
                return { ok: false as const, message: "The OpenCode service is not connected." };
              }
              const res = await fetch(
                prefixedApiUrl(
                  endpoint.url,
                  `/api/experimental/blob/${encodeURIComponent(row.blobID)}/content`,
                ),
                {
                  headers: { ...(endpoint.headers ?? {}) },
                  signal: AbortSignal.timeout(60_000),
                },
              );
              if (!res.ok || !res.body) {
                return {
                  ok: false as const,
                  message: `The daemon answered HTTP ${res.status} for this asset.`,
                };
              }
              await ensurePrivateDir(path.dirname(dest));
              const temp = `${dest}.${process.pid}.${Date.now().toString(36)}.part`;
              const handle = await fs.promises.open(temp, "w", PRIVATE_FILE_MODE);
              let total = 0;
              try {
                const reader = res.body.getReader();
                for (;;) {
                  const chunk = await reader.read();
                  if (chunk.done) break;
                  total += chunk.value.byteLength;
                  if (total > 128 * 1024 * 1024) {
                    await reader.cancel();
                    throw new Error("asset exceeds the 128 MiB cache limit");
                  }
                  await handle.write(chunk.value);
                }
              } catch (error) {
                await handle.close();
                await fs.promises.unlink(temp).catch(() => undefined);
                return {
                  ok: false as const,
                  message: error instanceof Error ? error.message : String(error),
                };
              }
              await handle.close();
              await fs.promises.rename(temp, dest);
              return { ok: true as const };
            } catch (error) {
              return {
                ok: false as const,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          },
          statFile: async (filePath) => {
            const stats = await fs.promises.stat(filePath);
            return { isFile: () => stats.isFile() };
          },
          openFile: async (filePath) => {
            await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(filePath));
          },
        },
      );
    },
    "jobs.list": async (p) => {
      const query = new URLSearchParams();
      const sessionID = optStr(p, "sessionID");
      if (sessionID) query.set("sessionID", sessionID);
      const kind = optStr(p, "kind");
      if (kind) query.set("kind", kind);
      const status = optStr(p, "status");
      if (status) query.set("status", status);
      const raw = await daemonJson(
        `/api/experimental/job${query.size > 0 ? `?${query.toString()}` : ""}`,
      );
      const rows: unknown[] = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown } | undefined)?.data)
          ? (raw as { data: unknown[] }).data
          : [];
      return rows.flatMap((row) => {
        const r = (row ?? {}) as Record<string, unknown>;
        const id = typeof r.id === "string" ? r.id : "";
        if (!id) return [];
        // One row shape per kind: shell carries `command`/`shellID`, subagent
        // `description`/`agent`, image `path`/`model`.
        const label =
          typeof r.command === "string"
            ? r.command
            : typeof r.description === "string"
              ? r.description
              : typeof r.path === "string"
                ? r.path
                : undefined;
        const detail =
          typeof r.agent === "string"
            ? r.agent
            : typeof r.model === "string"
              ? r.model
              : typeof r.shellID === "string"
                ? r.shellID
                : undefined;
        return [
          {
            id,
            kind: typeof r.kind === "string" ? r.kind : "job",
            status: typeof r.status === "string" ? r.status : "",
            ...(typeof r.title === "string" ? { title: r.title } : {}),
            ...(label ? { label } : {}),
            ...(detail ? { detail } : {}),
          },
        ];
      });
    },
    /**
     * Cancel one background job (2.4.0). Measured on 2.5.1: cancelling a
     * missing id is also a 204 (an idempotent no-op), so `ok` here means
     * "the daemon answered", not "a job visibly stopped".
     */
    "jobs.cancel": async (p) => {
      const id = str(p, "id");
      const res = await daemonCall(
        "POST",
        `/api/experimental/job/${encodeURIComponent(id)}/cancel`,
      );
      return { ok: res !== undefined };
    },
    // Fresh install: the sidebar's Install button. Same fire-and-forget shape.
    "cli.install": async () => {
      if (!cliUpdate) throw new Error("rpc: CLI installs are unavailable in this window");
      void cliUpdate.install();
      return cliUpdate.state;
    },
    "session.command": (p) => {
      const command = str(p, "command");
      const args = p.args as unknown;
      return api.sessionCommand(
        str(p, "sessionID"),
        command,
        typeof args === "string" ? args : undefined,
      );
    },
    "session.skill": (p) => api.sessionSkill(str(p, "sessionID"), str(p, "name")),
    "forms.pending": (p) =>
      api.formsList({
        sessionID: optStr(p, "sessionID"),
        directories: optStrArr(p, "directories"),
      }),
    "form.reply": (p) => {
      const answer = p.answer as Record<string, unknown> | undefined;
      if (!answer || typeof answer !== "object") throw new Error("rpc: missing 'answer'");
      const clean: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
      for (const [k, v] of Object.entries(answer)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") clean[k] = v;
        else if (Array.isArray(v) && v.every((x) => typeof x === "string"))
          clean[k] = v as string[];
      }
      return api.formReply(str(p, "sessionID"), str(p, "formID"), clean);
    },
    "form.cancel": (p) =>
      api.formCancel(str(p, "sessionID"), str(p, "formID"), optStr(p, "message")),
    // -- session parity ---------------------------------------------------------
    "session.export": (p) => api.exportSession(str(p, "sessionID")),
    "session.import": (p) => {
      if (typeof p.payload !== "object" || p.payload === null)
        throw new Error("rpc: missing 'payload'");
      return api.importSession(p.payload);
    },
    /**
     * Launch a subagent: create a child session under `parentID`, then start it
     * with the prompt. That is exactly the pair the TUI performs, so the child
     * runs the daemon's normal task loop and shows up in the subagents drawer
     * like any other child.
     */
    "subagent.launch": async (p) => {
      const parentID = str(p, "parentID");
      const text = str(p, "text");
      const dir = optStr(p, "directory") ?? preferredDirectory();
      const agent = optStr(p, "agent");
      const title = optStr(p, "title");
      // Create-then-start with a rollback: a failed start (a provider error is
      // the common case) must not leave a child session nobody can open.
      return launchSubagent(
        {
          create: (input) =>
            api.sessionCreate({
              ...(input.directory ? { directory: canonicalizeDirectory(input.directory) } : {}),
              parentID: input.parentID,
              ...(input.agent ? { agent: input.agent } : {}),
              ...(input.title ? { title: input.title } : {}),
            }),
          prompt: (sessionID, prompt) => api.prompt({ sessionID, text: prompt }),
          remove: (sessionID) => api.sessionRemove(sessionID),
        },
        {
          parentID,
          text,
          ...(dir ? { directory: dir } : {}),
          ...(agent ? { agent } : {}),
          ...(title ? { title } : {}),
        },
      );
    },
    "session.move": (p) =>
      api.moveSession(str(p, "sessionID"), canonicalizeDirectory(str(p, "directory"))),
    "session.revert.stage": (p) => {
      const files = p.files as unknown;
      return api.revertStage(
        str(p, "sessionID"),
        str(p, "messageID"),
        typeof files === "boolean" ? files : undefined,
      );
    },
    "session.revert.clear": (p) => api.revertClear(str(p, "sessionID")),
    "session.revert.commit": (p) => api.revertCommit(str(p, "sessionID")),
    "inbox.list": (p) => api.inboxList(str(p, "sessionID")),
    "inbox.cancel": (p) => api.inboxCancel(str(p, "sessionID"), str(p, "inboxID")),
    "inbox.steer": (p) => api.inboxSteer(str(p, "sessionID"), str(p, "inboxID")),
    "inbox.queue": (p) => api.inboxQueue(str(p, "sessionID"), str(p, "inboxID")),
    "inbox.replace": (p) => {
      const delivery = p.delivery === "steer" ? "steer" : "queue";
      return api.inboxReplace({
        sessionID: str(p, "sessionID"),
        originalID: str(p, "originalID"),
        replacementID: str(p, "replacementID"),
        text: typeof p.text === "string" ? p.text : "",
        files: inboxFiles(p.files),
        agents: inboxAgents(p.agents),
        skills: inboxSkills(p.skills),
        metadata: plainRecord(p.metadata),
        delivery,
      });
    },

    // -- instructions -----------------------------------------------------------
    "instructions.list": (p) => api.instructionsList(str(p, "sessionID")),
    "instructions.put": (p) => api.instructionPut(str(p, "sessionID"), str(p, "key"), p.value),
    "instructions.remove": (p) => api.instructionRemove(str(p, "sessionID"), str(p, "key")),

    // -- saved permissions -------------------------------------------------------
    "permissions.saved": () => api.savedPermissions(),
    "permissions.saved.remove": (p) => api.savedPermissionRemove(str(p, "id")),
    "permissions.saved.update": (p) =>
      api.savedPermissionUpdate(str(p, "id"), str(p, "action"), str(p, "resource")),
    // Read-only policy explainer. There is no write route: `config.update` in
    // this client generation only carries `shell`, so policies stay a config
    // file edit rather than something the extension writes.
    "permissions.policies": () => api.configPolicies(),

    // -- provider connect ---------------------------------------------------------
    "integration.connectKey": (p) =>
      api.connectKey(str(p, "integrationID"), str(p, "key"), optStr(p, "label")),
    /**
     * A declarative external connection (2.0.25+): Azure CLI, an AWS profile,
     * gcloud ADC. The server ships the form and validates the answer, so the
     * webview's values are forwarded as-is after a type check that keeps the
     * wire honest.
     */
    "integration.connectExternal": (p) => {
      const raw = p.answer;
      const answer: Record<string, string | number | boolean | string[]> = {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ) {
            answer[key] = value;
          } else if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
            answer[key] = value as string[];
          }
        }
      }
      return api.connectExternal(
        str(p, "integrationID"),
        str(p, "methodID"),
        answer,
        optStr(p, "label"),
      );
    },
    "integration.oauthConnect": (p) => {
      const methodID = optStr(p, "methodID");
      return api.oauthConnect(str(p, "integrationID"), methodID);
    },
    "integration.oauthStatus": (p) => api.oauthStatus(str(p, "integrationID"), str(p, "attemptID")),
    // Removes by LABEL, not by credential id. The caller has an integration
    // id and never a `cred_...`, and the server answers 204 either way, so an
    // id-based route would look like it worked while removing nothing.
    "credentials.removeLabeled": (p) =>
      api.credentialRemoveLabeled(str(p, "integrationID"), str(p, "label")),
    // Account switching. `credentials.list` returns the server's own order,
    // where index 0 is the ACTIVE credential: the wire has no `active` flag.
    "credentials.list": (p) => api.credentialList(str(p, "integrationID")),
    "credentials.activate": (p) => api.credentialActivate(str(p, "credentialID")),
    "credentials.update": (p) => api.credentialUpdate(str(p, "credentialID"), str(p, "label")),
    "credentials.remove": (p) => api.credentialRemove(str(p, "credentialID")),
    /** Create a stored key credential (2.0.20+), named by us rather than matched by label. */
    "credentials.create": (p) =>
      api.credentialCreate(
        str(p, "integrationID"),
        typeof p.label === "string" ? p.label : "",
        str(p, "key"),
        p.activate !== false,
      ),
    /**
     * Open the opencode config document in a VS Code editor. This is the whole
     * authoring surface for agents, providers, policies and plugins: the
     * published client has no write route that carries them (`ConfigUpdateInput`
     * is `shell` only), and opening the file keeps JSONC comments intact
     * instead of re-serializing the user's config.
     */
    "config.open": async (p) => {
      const scope: ConfigScope = p.scope === "project" ? "project" : "global";
      const workspaces = workspaceDirectories();
      const docs = await api.configDocuments().catch(() => []);
      const picked = pickConfigPath(docs, scope, workspaces, os.homedir());
      if (!picked.existing) {
        await fs.promises.mkdir(path.dirname(picked.path), { recursive: true });
        try {
          await fs.promises.writeFile(picked.path, "{}\n", { encoding: "utf8", flag: "wx" });
        } catch (e) {
          // A concurrent create is fine; anything else is a real failure.
          if ((e as { code?: string }).code !== "EEXIST") throw e;
        }
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(picked.path));
      await vscode.window.showTextDocument(doc, { preview: false });
      return { path: picked.path, scope, created: !picked.existing };
    },
    "plugins.list": () => api.pluginList(),
    "plugins.check": (p) => {
      const dir = optStr(p, "directory");
      return api.pluginCheck(dir ? canonicalizeDirectory(dir) : undefined);
    },
    "plugins.update": (p) => {
      const raw = p.targets as unknown;
      if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string" || t.length === 0))
        throw new Error("rpc: 'targets' must be a non-empty array of plugin ids");
      const dir = optStr(p, "directory");
      return api.pluginUpdate(raw as string[], dir ? canonicalizeDirectory(dir) : undefined);
    },
    "websearch.providers": () => api.websearchProviders(),
    "websearch.query": (p) => {
      const dir = optStr(p, "directory");
      return api.websearchQuery(
        str(p, "query"),
        dir ? canonicalizeDirectory(dir) : undefined,
        optStr(p, "providerID"),
      );
    },
    // One-shot side question. The answer comes back in the response and is never
    // persisted, so the webview shows it in a modal instead of the feed.
    "btw.ask": async (p) => ({
      text:
        (await api.sessionGenerate(str(p, "sessionID"), composeBtwPrompt(str(p, "question")))) ??
        "",
    }),
    /**
     * `/btw <question>` from the chat: the question is answered in its own
     * editor-tab webview panel (`AuxPanelManager`), not in a modal over the
     * chat, so the conversation stays usable while the model answers.
     */
    "btw.open": async (p) => {
      if (!auxPanels) {
        return { ok: false, message: "Editor tabs are not available in this window." };
      }
      const sessionID = optStr(p, "sessionID") ?? "";
      const question = optStr(p, "question") ?? "";
      const sessionTitle = optStr(p, "sessionTitle");
      return auxPanels.openBtw({
        sessionID,
        question,
        ...(sessionTitle ? { sessionTitle } : {}),
      });
    },
  };

  /** Shells and ptys. */
  const terminalHandlers: HandlerMap = {
    "session.shell": (p) => api.sessionShell(str(p, "sessionID"), str(p, "command")),
    "shell.list": (p) => {
      const dir = optStr(p, "directory");
      return api.shellList(dir ? canonicalizeDirectory(dir) : undefined);
    },
    "shell.get": (p) => {
      const dir = optStr(p, "directory");
      return api.shellGet(str(p, "id"), dir ? canonicalizeDirectory(dir) : undefined);
    },
    "shell.create": async (p) => {
      const dir = optStr(p, "directory");
      const cwd = optStr(p, "cwd");
      const rawTimeout = p.timeoutMs as unknown;
      const timeoutMs =
        typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
          ? Math.min(Math.max(rawTimeout, 1_000), 3_600_000)
          : undefined;
      const resolvedCwd = cwd ? canonicalizeDirectory(cwd) : undefined;
      if (resolvedCwd && !pathWithinRoots(resolvedCwd, hostPathRoots())) {
        if (!(await confirmOutsideWorkspace(resolvedCwd, "run a shell in"))) {
          throw new Error("rpc: shell working directory cancelled");
        }
      }
      return api.shellCreate(str(p, "command"), {
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(dir ? { directory: canonicalizeDirectory(dir) } : {}),
      });
    },
    "shell.output": (p) => {
      const dir = optStr(p, "directory");
      return api.shellOutput(str(p, "id"), dir ? canonicalizeDirectory(dir) : undefined);
    },
    "shell.remove": (p) => {
      const dir = optStr(p, "directory");
      return api.shellRemove(str(p, "id"), dir ? canonicalizeDirectory(dir) : undefined);
    },
    // -- terminal (pty) --------------------------------------------------------
    "pty.list": () => api.ptyList(),
    "pty.create": async (p) => {
      const command = optStr(p, "command");
      const title = optStr(p, "title");
      const cwd = optStr(p, "cwd");
      const rawArgs = p.args as unknown;
      const args = Array.isArray(rawArgs)
        ? rawArgs.filter((a): a is string => typeof a === "string")
        : undefined;
      const resolvedCwd = cwd ? canonicalizeDirectory(cwd) : undefined;
      if (resolvedCwd && !pathWithinRoots(resolvedCwd, hostPathRoots())) {
        if (!(await confirmOutsideWorkspace(resolvedCwd, "open a terminal in"))) {
          throw new Error("rpc: terminal working directory cancelled");
        }
      }
      return api.ptyCreate({
        ...(command ? { command } : {}),
        ...(args && args.length > 0 ? { args } : {}),
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(title ? { title } : {}),
      });
    },
    "pty.remove": (p) => {
      const ptyID = str(p, "ptyID");
      pty?.close(ptyID);
      return api.ptyRemove(ptyID);
    },
    "pty.resize": (p) => api.ptyResize(str(p, "ptyID"), num(p, "cols"), num(p, "rows")),
    "pty.connect": (p) => {
      if (!pty) throw new Error("rpc: terminal support is unavailable in this window");
      return pty.connect(str(p, "ptyID"));
    },
    "pty.disconnect": (p) => {
      pty?.close(str(p, "ptyID"));
      return Promise.resolve(true);
    },
    "session.environment": (p) => {
      const raw = p.variables as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("rpc: 'variables' must be an object of string values");
      const variables: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v === undefined || v === null) continue; // an empty row is not a variable
        if (typeof v !== "string")
          throw new Error(`rpc: environment value for '${k}' must be a string`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
          throw new Error(`rpc: '${k}' is not a valid environment variable name`);
        variables[k] = v;
      }
      return api.sessionEnvironment(str(p, "sessionID"), variables);
    },
    "debug.locations": () => api.debugLocations(),
    "debug.evictLocation": (p) =>
      api.debugEvictLocation(canonicalizeDirectory(str(p, "directory"))),
    "migration.status": () => api.migrationStatus(),
  };

  /** VCS, worktrees, workspace/dialog, settings, models/providers/MCP. */
  const workspaceHandlers: HandlerMap = {
    // -- vcs & worktrees ------------------------------------------------------------
    "vcs.info": (p) => {
      const dir = optStr(p, "directory");
      return api.vcsInfo(dir ? canonicalizeDirectory(dir) : undefined);
    },
    "vcs.status": (p) => {
      const dir = optStr(p, "directory");
      return api.vcsStatus(dir ? canonicalizeDirectory(dir) : undefined);
    },
    /** Initialize a repository where there is none (2.0.23's `vcs.init`). */
    "vcs.init": async (p) => {
      const dir = optStr(p, "directory") ?? preferredDirectory();
      await api.vcsInit(dir ? canonicalizeDirectory(dir) : undefined, optStr(p, "provider"));
      return true;
    },
    /** Branch names for the worktree base picker. */
    "vcs.branches": (p) => {
      const dir = optStr(p, "directory") ?? preferredDirectory();
      return api.vcsBranches(dir ? canonicalizeDirectory(dir) : undefined, optStr(p, "search"));
    },
    "worktree.list": (p) => {
      const scope = optStr(p, "scope") ?? preferredDirectory();
      return api.worktreeList(scope ? canonicalizeDirectory(scope) : undefined);
    },
    "worktree.create": (p) => {
      const directory = canonicalizeDirectory(str(p, "directory"));
      const name = optStr(p, "name");
      const from = optStr(p, "from");
      const scope = optStr(p, "scope") ?? preferredDirectory();
      return api.worktreeCreate(scope ? canonicalizeDirectory(scope) : undefined, {
        directory,
        ...(name ? { name } : {}),
        // `from` and `branch` are the base the worktree is cut from; the picker
        // sends whichever the user chose.
        ...(from ? { from } : {}),
        ...(optStr(p, "branch") ? { branch: optStr(p, "branch") } : {}),
      });
    },
    "worktree.remove": (p) => {
      const scope = optStr(p, "scope") ?? preferredDirectory();
      return api.worktreeRemove(
        scope ? canonicalizeDirectory(scope) : undefined,
        canonicalizeDirectory(str(p, "directory")),
        p.force === true,
      );
    },
    "worktree.refresh": (p) => {
      const scope = optStr(p, "scope") ?? preferredDirectory();
      return api.worktreeRefresh(scope ? canonicalizeDirectory(scope) : undefined);
    },
    /** Update the project's display name, icon or start command. */
    "project.update": (p) => {
      const scope = optStr(p, "scope") ?? preferredDirectory();
      const patch: {
        name?: string;
        iconUrl?: string;
        iconColor?: string;
        startCommand?: string;
      } = {};
      if (typeof p.name === "string") patch.name = p.name;
      if (typeof p.iconUrl === "string") patch.iconUrl = p.iconUrl;
      if (typeof p.iconColor === "string") patch.iconColor = p.iconColor;
      if (typeof p.startCommand === "string") patch.startCommand = p.startCommand;
      return api.projectUpdate(scope ? canonicalizeDirectory(scope) : undefined, patch);
    },
    "location.reload": () => api.locationReload(),
    "workspace.directory": async () => preferredDirectory(),
    "pick.folder": async () => {
      const pick = await vscode.window.showWorkspaceFolderPick({
        placeHolder: "Move session to which folder?",
      });
      return pick?.uri.fsPath;
    },
    "project.current": async (p) => {
      try {
        const dir = optStr(p, "directory");
        const res = await api.projectCurrent(dir ? canonicalizeDirectory(dir) : undefined);
        return res;
      } catch {
        return undefined;
      }
    },
    "dialog.saveText": async (p) => {
      const content = str(p, "content");
      const suggested = optStr(p, "suggestedName") ?? "export.json";
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(suggested),
      });
      if (!uri) return { saved: false };
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
      return { saved: true, path: uri.fsPath };
    },
    "dialog.openText": async (p) => {
      const filters = (p.filters as Record<string, string[]> | undefined) ?? {
        "Session export": ["json"],
      };
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters,
      });
      if (!uris || uris.length === 0) return undefined;
      const doc = await vscode.workspace.openTextDocument(uris[0]!);
      return doc.getText();
    },
    "settings.update": async (p) => {
      const updates = p.updates as Array<{ key?: unknown; value?: unknown }> | undefined;
      if (!Array.isArray(updates)) throw new Error("rpc: 'updates' must be an array");
      const cfg = vscode.workspace.getConfiguration("opencode2");
      const writes: Array<{ key: string; value: unknown }> = [];
      for (const u of updates) {
        const key = typeof u?.key === "string" ? u.key : "";
        if (!isSettingKey(key)) throw new Error(`rpc: unsupported setting '${key}'`);
        const check = validateSettingValue(key, u.value);
        if (!check.ok) throw new Error(`rpc: ${check.reason}`);
        writes.push({ key, value: u.value });
      }
      // Awaited: `update` can reject (read-only settings.json, a sync conflict).
      // Fire-and-forget made a failed write look applied until the pushed config
      // reverted the toggle, with no error ever shown.
      await Promise.all(
        writes.map((w) => cfg.update(w.key, w.value, vscode.ConfigurationTarget.Global)),
      );
      return true;
    },
    "models.default": () => api.defaultModel(),
    "providers.list": () => api.providers(),
    /**
     * Runtime settings plus the model list for one provider, read from
     * `provider.get` and `model.list`. Only the settings objects are forwarded;
     * a provider's settings can share a shape with a credential.
     */
    "providers.settings": async (p) => {
      const providerID = str(p, "providerID");
      const [settings, models, layers] = await Promise.all([
        api.providerSettings(providerID),
        api.providerModels(providerID).catch(() => []),
        api.configGet().catch(() => ({})),
      ]);
      const discovery = readProviderDiscovery(layers, providerID);
      const modelsWithCapabilities = models.map((model) => {
        const capabilities = readModelCapabilities(layers, providerID, model.id);
        return capabilities ? { ...model, capabilities } : model;
      });
      return {
        settings,
        models: modelsWithCapabilities,
        ...(discovery ? { discovery } : {}),
      };
    },
    /**
     * Save provider/model settings. There is no write route in the client
     * (`ConfigUpdateInput` carries only `shell`), so this merges into the
     * global config file and reloads the daemon. A `.jsonc` document is left
     * untouched: its `.json` sibling is written instead, and the daemon loads
     * both.
     */
    "providers.saveSettings": async (p) => {
      const providerID = str(p, "providerID");
      const rawSettings = (p.settings ?? {}) as Record<string, unknown>;
      const rawModels = (p.models ?? {}) as Record<string, unknown>;
      const discovery = p.discovery === undefined ? undefined : validateDiscoveryInput(p.discovery);

      const provider: ProviderSettingsPatch = {};
      for (const key of ["timeout", "headerTimeout", "chunkTimeout"] as const) {
        const value = rawSettings[key];
        if (value === undefined) continue;
        if (value === null) provider[key] = null;
        else if (typeof value === "number" && Number.isFinite(value) && value >= 0)
          provider[key] = value;
        else if (value === false) provider[key] = false;
        else throw new Error(`rpc: '${key}' must be a millisecond number, false, or null`);
      }
      for (const key of ["compaction", "transport", "encoding"] as const) {
        const value = rawSettings[key];
        if (value === undefined) continue;
        if (value !== null && typeof value !== "string") {
          throw new Error(`rpc: '${key}' must be a string or null`);
        }
        if (key === "compaction")
          provider.compaction = value as ProviderSettingsPatch["compaction"];
        else if (key === "transport")
          provider.transport = value as ProviderSettingsPatch["transport"];
        else provider.encoding = value as ProviderSettingsPatch["encoding"];
      }
      // Prompt-cache lifetime (2.2.0) and warming (2.2.6). Both are validated
      // rather than passed through: a malformed value in the config file would
      // make the daemon reject the whole document on the next load, and the
      // failure would look like the app broke the user's config.
      const cacheRaw = rawSettings.cache;
      if (cacheRaw === null) provider.cache = null;
      else if (cacheRaw !== undefined) {
        if (typeof cacheRaw !== "object" || Array.isArray(cacheRaw)) {
          throw new Error("rpc: 'cache' must be an object or null");
        }
        const ttl = (cacheRaw as Record<string, unknown>).ttl;
        if (ttl !== undefined && ttl !== null && !isCacheTtl(ttl)) {
          throw new Error("rpc: 'cache.ttl' must look like 5m, 30s, 2h or 1d");
        }
        provider.cache = { ttl: ttl === null ? null : (ttl as string | undefined) };
      }
      const warmingRaw = rawSettings.warming;
      if (warmingRaw === null) provider.warming = null;
      else if (typeof warmingRaw === "boolean") provider.warming = warmingRaw;
      else if (warmingRaw !== undefined) {
        if (typeof warmingRaw !== "object" || Array.isArray(warmingRaw)) {
          throw new Error("rpc: 'warming' must be a boolean, an object, or null");
        }
        const fields = warmingRaw as Record<string, unknown>;
        const interval = fields.interval;
        const duration = fields.duration;
        if (
          interval !== undefined &&
          interval !== null &&
          interval !== "auto" &&
          !isCacheTtl(interval)
        ) {
          throw new Error("rpc: 'warming.interval' must be 'auto', a duration, or null");
        }
        if (duration !== undefined && duration !== null && !isCacheTtl(duration)) {
          throw new Error("rpc: 'warming.duration' must be a duration or null");
        }
        provider.warming = {
          interval: interval === null ? null : (interval as string | undefined),
          duration: duration === null ? null : (duration as string | undefined),
        };
      }

      const models: Record<string, ModelSettingsPatch> = {};
      for (const [modelID, raw] of Object.entries(rawModels)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const patch: ModelSettingsPatch = {};
        for (const key of ["compaction", "encoding"] as const) {
          const value = (raw as Record<string, unknown>)[key];
          if (value === undefined) continue;
          if (value !== null && typeof value !== "string") {
            throw new Error(`rpc: model '${modelID}' ${key} must be a string or null`);
          }
          if (key === "compaction") patch.compaction = value as ModelSettingsPatch["compaction"];
          else patch.encoding = value as ModelSettingsPatch["encoding"];
        }
        const capabilitiesRaw = (raw as Record<string, unknown>).capabilities;
        if (capabilitiesRaw !== undefined) {
          patch.capabilities = validateModelCapabilitiesPatch(capabilitiesRaw, modelID);
        }
        if (Object.keys(patch).length > 0) models[modelID] = patch;
      }

      return queueConfigWrite(async () => {
        const workspaces = workspaceDirectories();
        const docs = await api.configDocuments().catch(() => []);
        const picked = pickConfigPath(docs, "global", workspaces, os.homedir());
        const writePath = settingsWritePath(picked.path);
        // Only a MISSING file is an empty base. Any other read failure (a Windows
        // sharing violation, EPERM) must surface: merging into `{}` would replace
        // the user's whole config with this one provider's settings.
        const existing = await readConfigForMerge(() => fs.promises.readFile(writePath, "utf8"));
        const parsed = existing === undefined ? {} : parseConfigText(existing);
        if (parsed === undefined) {
          throw new Error(
            `the config at ${writePath} is not valid JSON; fix it before saving settings`,
          );
        }
        const next = mergeProviderSettings(parsed, providerID, provider, models, discovery);
        await fs.promises.mkdir(path.dirname(writePath), { recursive: true });
        const tmp = configTempPath(writePath);
        await fs.promises.writeFile(tmp, serializeConfig(next), "utf8");
        await fs.promises.rename(tmp, writePath);
        const reloaded = await api
          .locationReload()
          .then(() => true)
          .catch(() => false);
        log.info(`provider settings saved: ${providerID} -> ${writePath} (reloaded=${reloaded})`);
        return { path: writePath, reloaded };
      });
    },
    /**
     * Top-level daemon compaction settings: the token buffer before
     * compaction triggers (`compaction.buffer`, 2.2.5: a count or `"20%"`)
     * and whether summaries run in the background (`compaction.background`,
     * on by default since 2.3.1). Read from the merged effective config;
     * `null` in either field means "not set here" (the daemon default).
     */
    "config.compaction": async () => {
      const cfg: Record<string, unknown> = await api
        .configGet()
        .catch(() => ({}) as Record<string, unknown>);
      const compaction =
        cfg.compaction && typeof cfg.compaction === "object" && !Array.isArray(cfg.compaction)
          ? (cfg.compaction as Record<string, unknown>)
          : {};
      const buffer = compaction.buffer;
      return {
        buffer: typeof buffer === "string" || typeof buffer === "number" ? buffer : null,
        background: typeof compaction.background === "boolean" ? compaction.background : null,
      };
    },
    /**
     * Save those two keys into the global config file, the same write path
     * (and the same safeguards) as provider settings: a `.jsonc` original is
     * never reformatted, a read failure other than "missing" surfaces instead
     * of replacing the user's config, and the daemon reloads afterwards.
     * Values are validated here because a malformed buffer would make the
     * daemon reject the whole document on its next load.
     */
    "config.compaction.set": async (p) => {
      const patch: TopLevelCompactionPatch = {};
      if (p.buffer !== undefined) {
        const buffer = p.buffer;
        if (buffer === null) patch.buffer = null;
        else if (typeof buffer === "number" && Number.isFinite(buffer) && buffer >= 0)
          patch.buffer = Math.floor(buffer);
        else if (
          typeof buffer === "string" &&
          /^\d{1,3}%$/.test(buffer) &&
          Number(buffer.slice(0, -1)) <= 100
        )
          patch.buffer = buffer;
        else throw new Error("rpc: 'buffer' must be a token count, a percentage like 20%, or null");
      }
      if (p.background !== undefined) {
        if (p.background === null) patch.background = null;
        else if (typeof p.background === "boolean") patch.background = p.background;
        else throw new Error("rpc: 'background' must be true, false, or null");
      }
      if (Object.keys(patch).length === 0) throw new Error("rpc: nothing to save");

      return queueConfigWrite(async () => {
        const workspaces = workspaceDirectories();
        const docs = await api.configDocuments().catch(() => []);
        const picked = pickConfigPath(docs, "global", workspaces, os.homedir());
        const writePath = settingsWritePath(picked.path);
        const existing = await readConfigForMerge(() => fs.promises.readFile(writePath, "utf8"));
        const parsed = existing === undefined ? {} : parseConfigText(existing);
        if (parsed === undefined) {
          throw new Error(
            `the config at ${writePath} is not valid JSON; fix it before saving settings`,
          );
        }
        const next = mergeTopLevelCompaction(parsed, patch);
        await fs.promises.mkdir(path.dirname(writePath), { recursive: true });
        const tmp = configTempPath(writePath);
        await fs.promises.writeFile(tmp, serializeConfig(next), "utf8");
        await fs.promises.rename(tmp, writePath);
        const reloaded = await api
          .locationReload()
          .then(() => true)
          .catch(() => false);
        log.info(`compaction config saved -> ${writePath} (reloaded=${reloaded})`);
        const saved =
          next.compaction && typeof next.compaction === "object"
            ? (next.compaction as Record<string, unknown>)
            : {};
        return {
          path: writePath,
          reloaded,
          buffer:
            typeof saved.buffer === "string" || typeof saved.buffer === "number"
              ? saved.buffer
              : null,
          background: typeof saved.background === "boolean" ? saved.background : null,
        };
      });
    },
    /**
     * A `command`-type connection (2.2.3's Claude Agent): start the daemon's
     * attempt, run the provider's own login line in a VS Code terminal, and poll
     * the attempt so the drawer can report the outcome.
     *
     * The command is the daemon's catalog value, not built here. A login usually
     * needs a browser round trip, so a poll that is still `pending` after the
     * window is not a failure: the attempt is left open (it expires on its own)
     * and the panel says it is still waiting rather than cancelling a login the
     * user is halfway through.
     */
    "providers.connectCommand": async (p) => {
      const integrationID = str(p, "integrationID");
      const methodID = str(p, "methodID");
      const validatedCommand = validateTerminalCommand(p.command);
      if (!validatedCommand.ok) throw new Error(validatedCommand.error);
      const command = validatedCommand.parts;
      const attemptID = await api.connectCommand(integrationID, methodID, optStr(p, "label"));
      if (!attemptID) throw new Error("the daemon did not return an attempt id");
      if (command.length > 0) {
        const terminal = vscode.window.createTerminal({ name: "OpenCode: connect provider" });
        terminal.show();
        terminal.sendText(command.join(" "), true);
        log.info(`provider command connect: ${methodID} -> ${command.join(" ")}`);
      }
      const deadline = Date.now() + 12_000;
      let last: { status: string; message?: string } = { status: "pending" };
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        last = await api.commandConnectStatus(integrationID, attemptID).catch(() => last);
        if (last.status !== "pending") break;
      }
      return { attemptID, ...last };
    },
    "mcp.list": () => api.mcpList(),
    /**
     * Read one MCP resource (2.5.0 `POST /api/experimental/mcp/{server}/app/resource`,
     * behind `experimental.mcp_apps`). The host fetches with daemon auth and
     * renders a script-free preview in the shared artifact panel; 404/403/503
     * read as needing 2.5.0 plus the flag instead of a silent empty view.
     */
    "mcp.resource.read": async (p) => {
      const server = optStr(p, "server") ?? "";
      const uri = optStr(p, "uri") ?? "";
      const sessionID = optStr(p, "sessionID") ?? "";
      if (!server || !uri) {
        return { ok: false, message: "That MCP resource has no server or uri to read." };
      }
      if (!sessionID) {
        return { ok: false, message: "Open a session first to read MCP resources." };
      }
      const raw = await daemonFetchRaw(
        "POST",
        `/api/experimental/mcp/${encodeURIComponent(server)}/app/resource${locationQuery(p)}`,
        { sessionID, uri },
        {
          timeoutMs: 30_000,
          maxBytes: 2 * 1024 * 1024,
          tooLargeMessage: "That MCP resource is too large to preview.",
        },
      );
      if (!raw) return { ok: false, message: "The OpenCode service did not answer." };
      if (!raw.ok) return mcpAppFailure(raw.status, raw.bytes.toString("utf8"));
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.bytes.toString("utf8"));
      } catch {
        return { ok: false, message: "The daemon returned an unreadable MCP resource." };
      }
      const content = normalizeMcpResourceContent(parsed, { server, uri });
      if (!content)
        return { ok: false, message: "The daemon returned an unreadable MCP resource." };
      artifactPanel.show(
        `MCP · ${server}`,
        composeMcpResourceHtml(content, content.uri || `${server} · ${uri}`),
      );
      return { ok: true, opened: "preview", parts: content.contents.length };
    },
    /**
     * Call one MCP app tool (2.5.0 `POST /api/experimental/mcp/{server}/app/call`).
     * Results are returned as structured data for the drawer, with the same
     * 404/403/503 explanations as the resource read.
     */
    "mcp.app.call": async (p) => {
      const server = optStr(p, "server") ?? "";
      const name = optStr(p, "name") ?? "";
      const sessionID = optStr(p, "sessionID") ?? "";
      if (!server || !name) {
        return { ok: false, message: "Choose an MCP server and a tool name to call." };
      }
      if (!sessionID) {
        return { ok: false, message: "Open a session first to call MCP app tools." };
      }
      let args: unknown;
      if (p.arguments !== undefined) {
        if (p.arguments === null || typeof p.arguments !== "object" || Array.isArray(p.arguments)) {
          return { ok: false, message: "MCP tool arguments must be a JSON object." };
        }
        args = p.arguments;
      }
      const raw = await daemonFetchRaw(
        "POST",
        `/api/experimental/mcp/${encodeURIComponent(server)}/app/call${locationQuery(p)}`,
        { sessionID, name, ...(args !== undefined ? { arguments: args } : {}) },
        {
          timeoutMs: 120_000,
          maxBytes: 2 * 1024 * 1024,
          tooLargeMessage: "The MCP tool answer is too large to show here.",
        },
      );
      if (!raw) return { ok: false, message: "The OpenCode service did not answer." };
      if (!raw.ok) return mcpAppFailure(raw.status, raw.bytes.toString("utf8"));
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.bytes.toString("utf8"));
      } catch {
        return { ok: false, message: "The daemon returned an unreadable MCP tool answer." };
      }
      const result = normalizeMcpAppCallResult(parsed);
      if (!result)
        return { ok: false, message: "The daemon returned an unreadable MCP tool answer." };
      return { ok: true, result };
    },
    "mcp.add": (p) => {
      const name = str(p, "name");
      const config = p.config as Record<string, unknown> | undefined;
      if (!config || typeof config !== "object") throw new Error("rpc: missing 'config'");
      return api.mcpAdd(name, config);
    },
    /** Authored config for one server, to prefill the editor. */
    "mcp.serverConfig": (p) => api.mcpServerConfig(str(p, "name")),
    "mcp.remove": (p) => api.mcpRemove(str(p, "name")),
    "mcp.resources": () => api.mcpResources(),
    "mcp.connect": (p) => api.mcpConnect(str(p, "name")),
    "mcp.disconnect": (p) => api.mcpDisconnect(str(p, "name")),
    "mcp.codemode": async (p) => {
      // Read the server's effective mcp config and re-add it with a toggled
      // codemode flag (V2 has no partial-update endpoint; mcp.add replaces
      // the named server's runtime config). Default is true per V2 docs.
      const cfg = await api.configGet();
      const servers =
        ((cfg.mcp as { servers?: Record<string, unknown> } | undefined)?.servers as
          Record<string, unknown> | undefined) ?? {};
      if (p.get === true) {
        // Read-only mode: report current codemode for every server.
        const out: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(servers)) {
          const cm = (value as { codemode?: unknown }).codemode;
          out[key] = cm === false ? false : true;
        }
        return out;
      }
      const name = str(p, "name");
      const existing = servers[name];
      if (typeof existing !== "object" || existing === null) {
        throw new Error(`Unknown MCP server: ${name}`);
      }
      await api.mcpAdd(name, {
        ...(existing as Record<string, unknown>),
        codemode: p.enabled !== false,
      });
      return true;
    },
    "providers.authCli": async (p) => {
      // Use the actually-resolved binary (opencode for the released CLI, the
      // pre-GA opencode2 binary for older installs) instead of a fixed name.
      const resolved = resolveCli ? await resolveCli() : undefined;
      // `display` is the human-friendly command the CLI resolver built for a
      // terminal (a shim path, or a node+script invocation); `program` on
      // Windows can be cmd.exe or node and has no auth subcommand.
      const bin = resolved ? `"${resolved.display.replace(/"/g, '\\"')}"` : "opencode";
      const name = optStr(p, "name");
      // Never interpolate the webview-supplied provider name into shell text:
      // it can carry spaces/quotes/metacharacters (`a; rm -rf ~`). Validate
      // against the safe CLI-arg alphabet and pass via argv array instead.
      if (name !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
        throw new Error("rpc: invalid provider name");
      const terminal = vscode.window.createTerminal({
        name: "OpenCode: connect provider",
      });
      terminal.show();
      // sendText takes a raw string (no argv form) — with the name validated
      // above, interpolation is safe; unvalidated input never reaches here.
      terminal.sendText(`${bin} auth login${name ? ` ${name}` : ""}`, true);
      log.info(`provider auth handoff: ${bin} auth login${name ? ` ${name}` : ""}`);
      return true;
    },
    "settings.open": async (p) => {
      const query = typeof p.query === "string" && p.query.length > 0 ? p.query : "opencode2";
      await vscode.commands.executeCommand("workbench.action.openSettings", query);
      return true;
    },
  };

  /** Editor integration: url/file open, diffs, images, attachments. */
  /**
   * Branch and commit review: the same native changes editor as the working
   * tree, with the left side taken from a ref instead of `HEAD`.
   *
   * `vcs.diff` supplies the file list for the range (`vcs.status` only knows the
   * working tree), and its patch text is used only when the changes editor is
   * unavailable. Nothing here renders a diff: `git:` resolves any ref, so VS Code
   * keeps the tree, the badges and the navigation.
   */
  async function openVcsRange(
    scope: string,
    mode: "branch" | "committed",
    base: string,
  ): Promise<boolean> {
    const { rows, text } = await api.vcsDiffPayload(mode, scope, base);
    if (rows.length === 0) {
      void vscode.window.showInformationMessage(`OpenCode: no changes against ${base}.`);
      return true;
    }
    const changes = rows.map((row): VcsFileChange => ({
      file: row.file,
      additions: row.additions ?? 0,
      deletions: row.deletions ?? 0,
      status: row.status === "added" || row.status === "deleted" ? row.status : "modified",
    }));
    const plan = planWorkingChanges(scope, changes);
    const totals = workingChangeTotals(changes);
    const title = workingChangesTitle({
      directory: scope,
      branch: `${mode === "branch" ? "vs" : "since"} ${base}`,
      fileCount: plan.length,
      added: totals.added,
      removed: totals.removed,
    });
    if (plan.length > 0 && plan.every((file) => isImagePath(file.absPath))) {
      return showImageDiff(
        plan.map((file) => ({
          name: file.relative,
          absPath: file.absPath,
          status: file.status,
        })),
        title,
        { leftRef: base },
      );
    }
    if (await workingDiffDocs.showChanges(plan, title, { leftRef: base })) return true;
    return workingDiffDocs.show(text, title);
  }

  const editorHandlers: HandlerMap = {
    /**
     * Pick a host folder to attach to a prompt. The V2 prompt wire accepts a
     * directory URI and expands it as a non-recursive listing; the host returns
     * a `file://` URL so the daemon validates it like any other attachment.
     */
    "files.pickFolder": async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Attach folder",
      });
      const uri = picked?.[0];
      if (!uri) return undefined;
      return { uri: uri.toString(), name: path.basename(uri.fsPath) };
    },
    "url.open": async (p) => {
      const raw = str(p, "url");
      // The webview is a trust boundary: only http(s) leaves the machine.
      // Anything else (file:, vscode:, command:, data:, javascript:) is refused.
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        throw new Error("rpc: invalid url");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        throw new Error(`rpc: refusing to open non-http(s) url`);
      const uri = vscode.Uri.parse(raw, true);
      await vscode.env.openExternal(uri);
      return true;
    },
    "file.open": async (p) => {
      const raw = str(p, "path");
      // handle file:line or file:line:col suffix
      const m = raw.match(/^(.+?):(\d+)(?::(\d+))?$/);
      const filePart: string = m?.[1] ?? raw;
      const line = m?.[2] ? parseInt(m[2], 10) : undefined;
      const col = m?.[3] ? parseInt(m[3], 10) : undefined;
      // resolve relative to workspace
      let uri: vscode.Uri;
      if (
        /^[a-zA-Z]:[\\/]/.test(filePart) ||
        filePart.startsWith("/") ||
        filePart.startsWith("\\")
      ) {
        uri = vscode.Uri.file(filePart);
      } else {
        const base = preferredDirectory() ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!base) throw new Error(`Cannot resolve relative path: ${raw}`);
        const joined = path.join(base, filePart);
        uri = vscode.Uri.file(joined);
      }
      if (!pathWithinRoots(uri.fsPath, hostPathRoots())) {
        if (!(await confirmOutsideWorkspace(uri.fsPath, "open"))) {
          throw new Error("rpc: open cancelled");
        }
      }
      // try to open, reveal line
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, {
        preview: false,
      });
      if (line !== undefined) {
        const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, (col ?? 1) - 1));
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
      return true;
    },
    "diff.previewPreApply": (p) => {
      // Native side-by-side preview of a proposed (not-yet-applied) change.
      const file = str(p, "file");
      const patch = str(p, "patch");
      const status = optStr(p, "status");
      const additions = typeof p.additions === "number" ? p.additions : undefined;
      const deletions = typeof p.deletions === "number" ? p.deletions : undefined;
      return diffPreview.preview({
        file,
        patch,
        additions,
        deletions,
        status,
      } satisfies WireFileDiff);
    },
    "diff.reviewRange": async (p) => {
      // The ref picker lives here rather than in the webview for the same reason
      // every other picker does: VS Code owns the QuickPick and the input box.
      const mode = optStr(p, "mode") === "committed" ? "committed" : "branch";
      const dir =
        optStr(p, "directory") ??
        preferredDirectory() ??
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!dir) throw new Error("rpc: no directory to review");
      const scope = canonicalizeDirectory(dir);
      let base: string | undefined;
      if (mode === "branch") {
        const refs = await api.vcsBranches(scope);
        if (refs.length === 0) {
          void vscode.window.showInformationMessage(
            "OpenCode: this repository reports no branches to compare against.",
          );
          return false;
        }
        base = await vscode.window.showQuickPick(refs, {
          title: "OpenCode: review against a branch",
          placeHolder: "Compare the working tree with this branch",
        });
      } else {
        const typed = await vscode.window.showInputBox({
          title: "OpenCode: review a commit",
          prompt: "Compare the working tree with this ref (a commit, tag or branch)",
          value: "HEAD~1",
          validateInput: (value) => (value.trim() === "" ? "a ref is required" : undefined),
        });
        base = typed?.trim();
      }
      if (!base) return false;
      return openVcsRange(scope, mode, base);
    },
    "diff.open": async (p) => {
      const file = optStr(p, "file");
      const diff = optStr(p, "diff") ?? "";
      const dir = optStr(p, "directory");
      // Changes-view mode (the header branch chip): open VS Code's native
      // multi-file changes editor. Sides come from the on-disk file + its
      // `git:` HEAD revision, so the server's patch text — stubbed for very
      // large files, and megabytes for a big repo — never crosses the bridge.
      if (dir) {
        const scope = canonicalizeDirectory(dir);
        // A range review compares a ref with the working tree, so the file list
        // comes from `vcs.diff` rather than `vcs.status`.
        const mode = optStr(p, "mode");
        if (mode === "branch" || mode === "committed") {
          const baseRef = optStr(p, "base");
          if (!baseRef) throw new Error(`rpc: 'base' is required for ${mode} review`);
          return openVcsRange(scope, mode, baseRef);
        }
        const all = await api.vcsFiles(scope);
        // Optional scoping to one turn ("review N files"): the webview sends
        // the paths its edit tools reported, which may be relative or absolute,
        // so resolve them the same way the server's rows are resolved. Compared
        // case-folded on Windows, where the two sources can disagree on case.
        const fold = (value: string): string =>
          process.platform === "win32" ? value.toLowerCase() : value;
        const wanted = Array.isArray(p.files)
          ? p.files.filter((f): f is string => typeof f === "string" && f.trim() !== "")
          : [];
        const wantedSet = new Set(wanted.map((f) => fold(resolveChangePath(scope, f))));
        const rows = wantedSet.size
          ? all.filter((row) => wantedSet.has(fold(resolveChangePath(scope, row.file))))
          : all;
        if (wantedSet.size > 0 && rows.length === 0) {
          // Everything the turn touched is clean: reverted, or already
          // committed. Say so rather than opening an empty changes editor.
          void vscode.window.showInformationMessage(
            "OpenCode: nothing to review for this turn. The files are unchanged or already committed.",
          );
          return true;
        }
        const plan = planWorkingChanges(scope, rows);
        const totals = workingChangeTotals(rows);
        const title = workingChangesTitle({
          directory: scope,
          branch: optStr(p, "branch"),
          fileCount: plan.length,
          added: totals.added,
          removed: totals.removed,
        });
        if (plan.length > 0 && plan.every((file) => isImagePath(file.absPath))) {
          return showImageDiff(
            plan.map((file) => ({
              name: file.relative,
              absPath: file.absPath,
              status: file.status,
            })),
            title,
          );
        }
        if (await workingDiffDocs.showChanges(plan, title)) return true;
        // Changes editor unavailable (no built-in Git / non-git VCS): fall back
        // to the raw patch document, fetched only now.
        return workingDiffDocs.show(diff || (await api.vcsDiff("working", scope)), title);
      }
      if (diff) {
        // Read-only provider doc — no save prompt on close (unlike untitled)
        return workingDiffDocs.show(diff, `OpenCode Diff: ${file ?? "working-tree"}`);
      }
      // No diff string: open whole-file diff via VS Code's git provider (shows full file)
      if (!file) throw new Error("rpc: missing 'file'");
      const base = preferredDirectory() ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      let fileUri: vscode.Uri;
      if (/^[a-zA-Z]:[\\/]/.test(file) || file.startsWith("/") || file.startsWith("\\"))
        fileUri = vscode.Uri.file(file);
      else if (base) fileUri = vscode.Uri.file(path.join(base, file));
      else throw new Error("no base");
      if (isImagePath(fileUri.fsPath)) {
        return showImageDiff(
          [
            {
              name: path.basename(fileUri.fsPath),
              absPath: fileUri.fsPath,
              status: "modified",
            },
          ],
          `Image diff: ${path.basename(fileUri.fsPath)}`,
        );
      }
      try {
        const gitUri = fileUri.with({
          scheme: "git",
          query: JSON.stringify({ path: fileUri.fsPath, ref: "HEAD" }),
        });
        await vscode.commands.executeCommand(
          "vscode.diff",
          gitUri,
          fileUri,
          `${path.basename(fileUri.fsPath)} ↔ Working Tree`,
        );
        return true;
      } catch {
        const doc = await vscode.workspace.openTextDocument(fileUri);
        await vscode.window.showTextDocument(doc, { preview: false });
        return true;
      }
    },
    "image.save": async (p) => {
      const data = str(p, "data");
      // Bound the decode: base64 inflates ~4/3, so 15M chars ≈ 11MB — the
      // webview must never OOM the extension host with one upload. The name
      // is kept verbatim (it dates from image-only days) but the payload may
      // be any attachable file: PDF, text/code, audio, video, or image. The
      // server sniffs content from disk, so no mime handling is needed here.
      if (data.length > 15_000_000) throw new Error("rpc: file too large (max ~11MB)");
      const name = optStr(p, "name") ?? `file-${Date.now()}`;
      const dir = attachmentDir();
      // Refuse a symlinked/foreign-owned temp root and keep the dir private.
      await ensurePrivateDir(dir);
      // sanitize name (preserves dots so the real extension survives)
      const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filePath = path.join(dir, `${Date.now()}-${randomBytes(4).toString("hex")}-${safe}`);
      const buf = Buffer.from(data, "base64");
      // `wx` refuses to follow an existing file/symlink at the generated path;
      // 0600 keeps copied attachments owner-readable on POSIX.
      await fs.promises.writeFile(filePath, buf, {
        mode: PRIVATE_FILE_MODE,
        flag: "wx",
      });
      // The V2 server validates `files[].uri` as a URI — a bare Win32 path
      // (`C:\...`) is rejected with `InvalidRequestError field: files /
      // Unsupported attachment URI`. Advertise a proper `file://` URL.
      return { uri: vscode.Uri.file(filePath).toString(), name: safe };
    },
    /**
     * Bounded, read-only preview of a local attachment. The webview cannot load
     * `file:` URLs (CSP), so the host inlines images as `data:` and returns text
     * for source files. Remote/other schemes are link-only ("remote").
     */
    "attachment.preview": async (p): Promise<AttachmentPreviewResult> => {
      const raw = str(p, "uri");
      const name = optStr(p, "name");
      const mime = optStr(p, "mime");
      // A daemon media reference (`experimental.media_blob`): the webview cannot
      // send the daemon's auth, so the host fetches the bytes and inlines them.
      const mediaHash = mediaHashFromUri(raw);
      if (mediaHash) {
        try {
          const res = await daemonFetchRaw(
            "GET",
            `/api/experimental/media/${encodeURIComponent(mediaHash)}`,
            undefined,
            {
              timeoutMs: 15_000,
              maxBytes: PREVIEW_IMAGE_MAX_BYTES,
              tooLargeMessage: "The media file is too large to preview inline.",
            },
          );
          if (!res) return { kind: "none", reason: "unreadable", path: raw };
          if (!res.ok) return { kind: "none", reason: "unreadable", path: raw };
          const contentType = (res.contentType.split(";")[0] ?? "").trim().toLowerCase();
          const effectiveMime =
            contentType && contentType !== "application/octet-stream"
              ? contentType
              : (mime ?? contentType);
          const label = name ?? mediaHash;
          const plan = planAttachmentPreview({
            size: res.bytes.byteLength,
            mime: effectiveMime,
            name: label,
          });
          if (plan.kind === "none") return { ...plan, path: raw };
          if (plan.kind === "image") {
            return {
              kind: "image",
              dataUrl: `data:${plan.mime};base64,${res.bytes.toString("base64")}`,
              path: raw,
            };
          }
          if (plan.kind === "text") {
            return {
              kind: "text",
              text: res.bytes.subarray(0, PREVIEW_TEXT_MAX_BYTES).toString("utf8"),
              truncated: res.bytes.byteLength > PREVIEW_TEXT_MAX_BYTES,
              path: raw,
            };
          }
          return { kind: "none", reason: "binary", path: raw };
        } catch {
          return { kind: "none", reason: "too-large", path: raw };
        }
      }
      // Resolve the target. Tool file parts sometimes carry a bare host path
      // (`C:\...`) instead of a `file:` URI, so check for one first: `Uri.parse`
      // would read a Windows drive letter as a scheme. Anything else (http,
      // data, a bare relative path) is link-only.
      let filePath: string;
      if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
        filePath = raw;
      } else {
        let uri: vscode.Uri;
        try {
          uri = vscode.Uri.parse(raw, true);
        } catch {
          return { kind: "none", reason: "remote" };
        }
        if (uri.scheme !== "file") return { kind: "none", reason: "remote" };
        filePath = uri.fsPath;
      }
      if (!pathWithinRoots(filePath, hostPathRoots())) {
        return { kind: "none", reason: "outside-workspace", path: filePath };
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        return { kind: "none", reason: "unreadable", path: filePath };
      }
      const label = name ?? path.basename(filePath);
      const plan = planAttachmentPreview({
        size: stat.size,
        isDirectory: stat.isDirectory(),
        mime,
        name: label,
      });
      try {
        if (plan.kind === "folder") return { kind: "folder", path: filePath };
        if (plan.kind === "none") return { ...plan, path: filePath };
        if (plan.kind === "text") {
          // Read only the cap (+1 byte to detect truncation): a multi-GB log must
          // never be pulled into the extension host.
          const fh = await fs.promises.open(filePath, "r");
          try {
            const len = Math.min(stat.size, PREVIEW_TEXT_MAX_BYTES + 1);
            const buf = Buffer.alloc(len);
            const { bytesRead } = await fh.read(buf, 0, len, 0);
            return {
              kind: "text",
              text: buf.subarray(0, Math.min(bytesRead, PREVIEW_TEXT_MAX_BYTES)).toString("utf8"),
              truncated: stat.size > PREVIEW_TEXT_MAX_BYTES,
              path: filePath,
            };
          } finally {
            await fh.close();
          }
        }
        // Image: the plan already rejected anything over the cap, so one read is safe.
        const buf = await fs.promises.readFile(filePath);
        return {
          kind: "image",
          dataUrl: `data:${plan.mime};base64,${buf.toString("base64")}`,
          path: filePath,
        };
      } catch {
        return { kind: "none", reason: "unreadable", path: filePath };
      }
    },
  };

  /** Companion server status/autostart/update and the mobile reminder. */
  const companionHandlers: HandlerMap = {
    "companion.status": async () => companionPayload(),
    "companion.devices": async () => ({ devices: companion?.pairedDevices() ?? [] }),
    "companion.revokeDevice": async (p) => {
      if (!companion) throw new Error("companion server not available");
      const id = str(p, "id");
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("invalid device id");
      const revoked = companion.revokePairedDevice(id);
      return { revoked, devices: companion.pairedDevices() };
    },
    "companion.pair": async () => {
      const cfg = readListenConfig();
      // Global mode runs the companion detached, so mint inside that process
      // over HTTP; in-process mode mints on the object itself. The code must
      // live where it is redeemed, or the route would never find it.
      if (readListenGlobal() && supervisor) {
        const minted = await mintPairOverHttp(cfg);
        if (!minted) {
          throw new Error(
            "The background companion did not answer the pairing request. Check that it is running, then try again.",
          );
        }
        return minted;
      }
      if (!companion) throw new Error("companion server not available");
      return companion.mintPair();
    },
    "companion.update": async (p) => {
      const cfg = vscode.workspace.getConfiguration("opencode2");
      // Validate & coerce EVERY field before writing any — a late failure
      // must not leave settings half-updated while the running server kept
      // the previous bind config.
      const writes: Array<[string, unknown]> = [];
      if (p.enabled !== undefined) {
        if (typeof p.enabled !== "boolean") throw new Error("enabled must be boolean");
        writes.push(["server.listenEnabled", p.enabled]);
      }
      if (p.hostname !== undefined) {
        if (typeof p.hostname !== "string" || !p.hostname.trim())
          throw new Error("hostname must be non-empty string");
        writes.push(["server.listenHostname", p.hostname.trim()]);
      }
      if (p.port !== undefined) {
        const n = typeof p.port === "number" ? p.port : Number(p.port);
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("port must be 1-65535");
        writes.push(["server.listenPort", n]);
      }
      if (p.username !== undefined) {
        if (typeof p.username !== "string") throw new Error("username must be string");
        writes.push(["server.listenUsername", p.username]);
      }
      let passwordChange: string | undefined;
      if (p.password !== undefined) {
        if (typeof p.password !== "string") throw new Error("password must be string");
        // Stored in SecretStorage, never in settings (SEC-04).
        passwordChange = p.password;
      }
      if (p.cors !== undefined) {
        if (!Array.isArray(p.cors) || !p.cors.every((x) => typeof x === "string"))
          throw new Error("cors must be string[]");
        const validated = validateCorsEntries(p.cors);
        if (!validated.ok) throw new Error(validated.error);
        writes.push(["server.listenCors", validated.values]);
      }
      if (p.global !== undefined) {
        if (typeof p.global !== "boolean") throw new Error("global must be boolean");
        writes.push(["server.listenGlobal", p.global]);
      }
      if (p.tunnel !== undefined) {
        if (typeof p.tunnel !== "boolean") throw new Error("tunnel must be boolean");
        writes.push(["server.listenTunnel", p.tunnel]);
      }
      if (p.startAtLogin !== undefined) {
        if (typeof p.startAtLogin !== "boolean") throw new Error("startAtLogin must be boolean");
        writes.push(["server.startAtLogin", p.startAtLogin]);
      }
      // A setting contributed by a newer build than the one this window loaded
      // cannot be written: VS Code's configuration registry is stale until the
      // window reloads. The drawer reverts the control, so say why once and
      // offer the fix instead of leaving the user with a dead toggle.
      let staleManifestNotified = false;
      const reportStaleManifest = (): void => {
        if (staleManifestNotified) return;
        staleManifestNotified = true;
        void vscode.window
          .showWarningMessage(
            "OpenCode: this window is running an older version of the extension than the one installed, so the new companion settings cannot be saved. Reload the window to pick them up.",
            "Reload Window",
          )
          .then((choice) => {
            staleManifestNotified = false;
            if (choice === "Reload Window") {
              void vscode.commands.executeCommand("workbench.action.reloadWindow");
            }
          });
      };
      const tryUpdate = async (key: string, value: unknown): Promise<void> => {
        try {
          await cfg.update(key, value, vscode.ConfigurationTarget.Global);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (msg.includes("not a registered configuration")) {
            reportStaleManifest();
            throw new Error(
              `${msg}. The extension was updated while this window was open; reload the window (Developer: Reload Window) and try again.`,
            );
          }
          throw e;
        }
      };
      for (const [key, value] of writes) await tryUpdate(key, value);
      if (passwordChange !== undefined) await writeCompanionPassword(passwordChange);
      // Exactly one home may own the port, and only `syncServers` (which mirrors
      // `syncExtensionServer()` in extension.ts) knows which. Starting the
      // in-process listener here unconditionally is what left a window's
      // listener holding the port with background mode on — the user then got a
      // working phone URL, no tray icon, and no explanation.
      if (syncServers) {
        await syncServers();
      } else {
        if (supervisor) await supervisor.sync();
        if (companion) await companion.start();
      }
      // The start-at-login setting cascades (companion + background mode) and
      // rewrites the login artifacts — reconcile it after the other writes.
      if (autostart) await autostart.sync({ settingChanged: p.startAtLogin !== undefined });
      return companionPayload();
    },
    "companion.autostart": async (p) => {
      if (!autostart) throw new Error("companion autostart not available");
      const action = p.action;
      if (action === "remove") {
        await autostart.remove();
      } else if (action === "retry") {
        await autostart.sync();
      } else {
        throw new Error('action must be "retry" or "remove"');
      }
      return companionPayload();
    },
    "companion.restart": async () => {
      if (!supervisor && !companion) throw new Error("companion server not available");
      if (supervisor) await supervisor.restart();
      if (syncServers) await syncServers();
      else if (companion) await companion.start();
      return companionPayload();
    },
    "mobile.remind.get": () => {
      const remind = globalStorage?.get<boolean>("mobile.remind", false) ?? false;
      const notified = globalStorage?.get<boolean>("mobile.notified", false) ?? false;
      const appLive = MOBILE_APP_RELEASE.status === "live";
      const state: MobileRemindState = {
        remind,
        notified,
        appLive,
        ...(MOBILE_APP_RELEASE.storeUrl ? { storeUrl: MOBILE_APP_RELEASE.storeUrl } : {}),
      };
      return Promise.resolve(state);
    },
    "mobile.remind.set": (p) => {
      if (typeof p.remind !== "boolean") throw new Error("remind must be boolean");
      void globalStorage?.update("mobile.remind", p.remind);
      const notified = globalStorage?.get<boolean>("mobile.notified", false) ?? false;
      const appLive = MOBILE_APP_RELEASE.status === "live";
      const state: MobileRemindState = {
        remind: p.remind,
        notified,
        appLive,
        ...(MOBILE_APP_RELEASE.storeUrl ? { storeUrl: MOBILE_APP_RELEASE.storeUrl } : {}),
      };
      // Opting in after the release fires the one-time toast immediately.
      if (shouldNotifyMobileRelease(state)) void maybeNotifyMobileRelease(globalStorage);
      return Promise.resolve(state);
    },
  };

  /**
   * The optional voice feature. The webview only ever asks to open one; the
   * decision, the token, the page URL and the watch loop all live in
   * `VoiceService`, so nothing here can leak a credential into a reply.
   */
  const voiceHandlers: HandlerMap = {
    "voice.open": async () => voice.open(),
    "voice.cancel": () => Promise.resolve({ cancelled: voice.cancel() }),
    /**
     * Say the reply to a spoken request in the live call (2.1.3+).
     *
     * Only a run the webview marked as delegated reaches this, and only while
     * the page is watching a call: with no call there is nothing to say into.
     * The daemon injects the text into the provider session, so this never
     * needs the page's token and never touches the browser tab.
     */
    "speech.catalog": () => api.speechModels(),
    /**
     * Generate spoken audio with the daemon's 2.6.0 speech route. Text comes
     * from the request or from the active session's latest assistant reply;
     * the first speech model is used when the caller does not choose one.
     */
    "speech.speak": async (p) => {
      const sessionID = optStr(p, "sessionID");
      let text = typeof p.text === "string" ? p.text.trim() : "";
      if (!text && sessionID) {
        text = lastAssistantText(await api.messages(sessionID), 8000) ?? "";
      }
      if (!text) throw new Error("No text to read aloud.");
      text = speakableText(text, 8000);
      const catalog = await api.speechModels();
      const requested = parseModelRef(p.model);
      const model = resolveSpeechModel(catalog.speech, requested);
      if (!model) {
        throw new Error(
          requested
            ? "That speech model is not available on this daemon."
            : "No speech model is available on this daemon. Configure a provider with a speech model first.",
        );
      }
      const voice = typeof p.voice === "string" ? p.voice.trim() : "";
      const raw = await daemonFetchRaw(
        "POST",
        "/api/experimental/generate/speech",
        buildSpeechBody(model, text, voice || undefined),
        {
          timeoutMs: 60_000,
          maxBytes: 16 * 1024 * 1024,
          tooLargeMessage: "The generated speech audio was too large to play.",
        },
      );
      if (!raw) throw new Error("The OpenCode service did not answer.");
      if (!raw.ok) throw new Error(speechErrorText(raw.status, raw.bytes.toString("utf8")));
      if (raw.bytes.byteLength === 0) throw new Error("The speech service returned no audio.");
      const mime = raw.contentType.split(";")[0]?.trim() || "audio/mpeg";
      return { audio: raw.bytes.toString("base64"), mime };
    },
    "speech.dictate": async (p) => {
      const catalog = await api.speechModels();
      const requested = parseModelRef(p.model);
      const model = resolveSpeechModel(catalog.transcription, requested);
      if (!model) {
        return {
          kind: "unavailable",
          reason: requested
            ? "That transcription model is not available on this daemon."
            : "No transcription model is available on this daemon. Configure a provider with a transcription model first.",
        };
      }
      return voice.dictate({ model: { providerID: model.providerID, id: model.id } });
    },
  };

  /** The full RPC surface: one merged map so the dispatch below is a single lookup. */
  const handlers: HandlerMap = {
    ...sessionHandlers,
    ...conversationHandlers,
    ...serviceHandlers,
    ...terminalHandlers,
    ...workspaceHandlers,
    ...editorHandlers,
    ...companionHandlers,
    ...voiceHandlers,
  };

  /** Handle one request; never throws — failures become RpcResponse errors. */
  async function handle(
    request: RpcRequest,
  ): Promise<{ id: number; ok: boolean; result?: unknown; error?: string }> {
    const handler = handlers[request.method] as Handler | undefined;
    if (!handler) {
      return {
        id: request.id,
        ok: false,
        error: `Unknown rpc method: ${String(request.method)}`,
      };
    }
    try {
      const result = await handler(request.params ?? {});
      return { id: request.id, ok: true, result };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : (() => {
                try {
                  const s = JSON.stringify(error);
                  return s && s !== "{}" ? s.slice(0, 2000) : String(error);
                } catch {
                  return String(error);
                }
              })();
      log.error(`rpc ${request.method} failed`, error);
      return { id: request.id, ok: false, error: message };
    }
  }

  return {
    handle,
    getActiveSessionId,
    /** The last text selected in the transcript, for the context-menu Copy. */
    getSelectedText,
    /** The optional voice feature, so the host can attach its webview sink. */
    voice,
    /** Explorer badges for the files the current turn wrote to. */
    agentFiles,
    /** True when the webview marked this session "Allow for session". */
    isSessionAutoAccepted,
    /** IDs of sessions running anywhere, for the CLI update's restart guard. */
    activeSessionIds: () => api.sessionActive(),
    /** Last session the user had open (persisted in workspaceState). */
    getLastSession: (): string | undefined => storage?.get<string>("lastSession"),
    /** Disposable for diff document providers. */
    previews: {
      dispose: () => {
        diffPreview.dispose();
        workingDiffDocs.dispose();
      },
    } as unknown as vscode.Disposable,
  };
}

/**
 * One-time release toast for opted-in users. Marks `mobile.notified` before
 * showing so concurrent activates cannot double-fire.
 */
export async function maybeNotifyMobileRelease(globalState?: vscode.Memento): Promise<void> {
  if (!globalState) return;
  const remind = globalState.get<boolean>("mobile.remind", false);
  const notified = globalState.get<boolean>("mobile.notified", false);
  const appLive = MOBILE_APP_RELEASE.status === "live";
  const state: MobileRemindState = {
    remind,
    notified,
    appLive,
    ...(MOBILE_APP_RELEASE.storeUrl ? { storeUrl: MOBILE_APP_RELEASE.storeUrl } : {}),
  };
  if (!shouldNotifyMobileRelease(state)) return;
  await globalState.update("mobile.notified", true);
  const choice = await vscode.window.showInformationMessage(
    "OC2 Companion is live on Google Play.",
    "Get it on Google Play",
    "Dismiss",
  );
  if (choice === "Get it on Google Play" && MOBILE_APP_RELEASE.storeUrl) {
    try {
      await vscode.env.openExternal(vscode.Uri.parse(MOBILE_APP_RELEASE.storeUrl, true));
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * Win32 drive-letter canonicalization. VERIFIED LIVE 2026-08-26: the V2
 * server's instruction initializer crashes ("Maximum call stack size
 * exceeded" → Instructions.InitializationBlocked) when a session's location
 * carries a lowercase drive letter — every prompt then silently fails to
 * persist. Uppercasing the drive avoids the poisoned state entirely.
 */
export { canonicalizeDirectory } from "./directory";

/** All workspace folders (canonicalized), for multi-root global-config guards. */
export function workspaceDirectories(): string[] {
  return [
    ...new Set(
      (vscode.workspace.workspaceFolders ?? [])
        .filter((f) => f.uri.scheme === "file")
        .map((f) => canonicalizeDirectory(f.uri.fsPath)),
    ),
  ];
}

/** Multi-root: prefer the workspace folder of the focused editor, else first. */
export function preferredDirectory(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  let candidate: string | undefined;
  if (editor) {
    candidate = vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath;
  }
  if (!candidate) {
    const fallback =
      vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "file") ??
      vscode.workspace.workspaceFolders?.[0];
    candidate = fallback?.uri.fsPath;
  }
  return candidate ? canonicalizeDirectory(candidate) : undefined;
}

export type RpcDispatcher = ReturnType<typeof createRpcDispatcher>;
