/**
 * Editor-surface actions.
 *
 * One command, reachable from the editor context menu and the Command Palette,
 * that turns a selection into a staged prompt in the sidebar composer. The
 * composition itself is pure (`selectionPrompt.ts`); this file is the vscode
 * half: read the editor, resolve the path, collect overlapping diagnostics,
 * reveal the sidebar.
 *
 * The prompt is STAGED, not sent. The webview owns sending, so there is one
 * send path (with its queue/steer semantics and new-session handling) and the
 * user always sees what is about to go out. `editor.sendImmediately` asks the
 * composer to send it for them.
 */
import * as vscode from "vscode";
import { composeSelectionPrompt, type SelectionDiagnostic } from "./selectionPrompt";

export interface EditorActionsDeps {
  /** Stage a composed prompt in the sidebar composer. */
  prefill(text: string, autoSend: boolean): void;
  /** Stage file attachments (an editor selection range) in the composer. */
  attach(files: Array<{ uri: string; name?: string }>): void;
}

/** Map the vscode severity enum onto the plain shape the composer knows. */
function severityName(severity: vscode.DiagnosticSeverity): SelectionDiagnostic["severity"] {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

/** Diagnostics whose range overlaps the selection, in the order the server gave them. */
function overlappingDiagnostics(
  document: vscode.TextDocument,
  selection: vscode.Selection,
): SelectionDiagnostic[] {
  return vscode.languages
    .getDiagnostics(document.uri)
    .filter((diagnostic) => diagnostic.range.intersection(selection) !== undefined)
    .map((diagnostic) => ({
      severity: severityName(diagnostic.severity),
      line: diagnostic.range.start.line + 1,
      column: diagnostic.range.start.character + 1,
      message: diagnostic.message,
    }));
}

/**
 * Last line the caret is actually on. A selection ending at column 0 of a line
 * does not include that line, so reporting it would overstate the range.
 */
function lastSelectedLine(selection: vscode.Selection): number {
  const end = selection.end.line + 1;
  if (selection.end.character === 0 && selection.end.line > selection.start.line) return end - 1;
  return end;
}

export function registerEditorActions(
  context: vscode.ExtensionContext,
  deps: EditorActionsDeps,
): void {
  // The command id is a literal because `npm run audit` scrapes registrations
  // from source to prove every declared command is actually registered.
  const command = vscode.commands.registerCommand("opencode2.askSelection", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(
        "OpenCode: open a file and select some code first.",
      );
      return;
    }
    if (editor.selection.isEmpty) {
      void vscode.window.showInformationMessage("OpenCode: select some code first.");
      return;
    }

    const config = vscode.workspace.getConfiguration("opencode2");
    const includeDiagnostics = config.get<boolean>("editor.includeDiagnostics", true);
    const autoSend = config.get<boolean>("editor.sendImmediately", false);
    const document = editor.document;
    const selection = editor.selection;

    const prompt = composeSelectionPrompt({
      path: vscode.workspace.asRelativePath(document.uri, false),
      languageId: document.languageId,
      startLine: selection.start.line + 1,
      endLine: lastSelectedLine(selection),
      text: document.getText(selection),
      diagnostics: includeDiagnostics ? overlappingDiagnostics(document, selection) : [],
    });

    deps.prefill(prompt, autoSend);
    await vscode.commands.executeCommand("opencode2.focus");
  });

  // "Attach Selection": stage the selected lines as a ranged file attachment
  // (`file:...?start=&end=`) instead of inlining the text. Staged, never sent.
  const attachCommand = vscode.commands.registerCommand("opencode2.attachSelection", async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(
        "OpenCode: open a file and select some code first.",
      );
      return;
    }
    if (editor.selection.isEmpty) {
      void vscode.window.showInformationMessage("OpenCode: select some code first.");
      return;
    }
    if (editor.document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage(
        "OpenCode: save this file first, then attach its lines.",
      );
      return;
    }
    const start = editor.selection.start.line + 1;
    const end = lastSelectedLine(editor.selection);
    const uri = editor.document.uri.with({ query: `start=${start}&end=${end}` }).toString();
    const name = editor.document.fileName.split(/[\\/]/).pop() ?? "selection";
    deps.attach([{ uri, name }]);
    await vscode.commands.executeCommand("opencode2.focus");
  });

  context.subscriptions.push(command, attachCommand);
}
