/**
 * Pure insertion-ordered bounded map shared by the preview document providers.
 *
 * Kept dependency-free so the oldest-first eviction rule is unit-testable
 * without VS Code.
 */
export class BoundedTextStore {
  private readonly entries = new Map<string, string>();
  private counter = 0;

  constructor(
    private readonly limit = 20,
    private readonly makeKey: (counter: number) => string = (counter) => String(counter),
  ) {}

  /** Store content and return the key that addresses it. */
  put(content: string): string {
    while (this.entries.size >= this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const key = this.makeKey(this.counter++);
    this.entries.set(key, content);
    return key;
  }

  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
