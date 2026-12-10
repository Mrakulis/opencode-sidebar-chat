/**
 * Small, vscode-free async helpers shared by the extension host and the
 * companion supervision code. Kept dependency-free so both an extension-host
 * module and a plain node module can import it.
 */

/** Resolve after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
