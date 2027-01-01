/**
 * Paired-device registry for revocable companion pairing tokens.
 *
 * New pair tokens carry a random device id (`<exp>.<deviceId>.<hmac>`). This
 * store remembers issued devices and lets the extension list and revoke them.
 * It is shared as a small JSON file between the extension host and the detached
 * companion host (both use the same runtime directory), so a revocation typed
 * in the drawer reaches a detached host on its next auth check. When no path is
 * configured (unit tests, ephemeral hosts) it stays in memory.
 *
 * vscode-free so plain node tests can load it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { PAIR_TOKEN_TTL_MS } from "./pairing";
import { lockPrivateFilePermissions } from "./companionAutostart";

export interface PairedDevice {
  id: string;
  createdAt: number;
  expiresAt: number;
  label?: string;
}

interface StoreFile {
  version: 1;
  devices: PairedDevice[];
}

function validDevice(value: unknown): value is PairedDevice {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.id === "string" &&
    /^[0-9a-f]{32}$/.test(d.id) &&
    typeof d.createdAt === "number" &&
    typeof d.expiresAt === "number" &&
    (d.label === undefined || typeof d.label === "string")
  );
}

export class PairDeviceStore {
  private memory: PairedDevice[] = [];

  constructor(private readonly filePath?: string) {}

  private read(now: number): PairedDevice[] {
    let devices: PairedDevice[] = [];
    if (this.filePath) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<StoreFile>;
        if (Array.isArray(raw.devices)) devices = raw.devices.filter(validDevice);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          // A corrupt/unreadable registry fails closed: device tokens cannot be
          // verified, but the master password still works so the user can re-pair.
          return [];
        }
      }
    } else {
      devices = this.memory;
    }
    const active = devices.filter((device) => device.expiresAt > now);
    if (active.length !== devices.length) this.write(active);
    return active;
  }

  private write(devices: PairedDevice[]): void {
    this.memory = devices;
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices } satisfies StoreFile, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      lockPrivateFilePermissions(tmp);
      fs.renameSync(tmp, this.filePath);
    } catch {
      /* the in-memory copy still covers this process; a later write retries */
    }
  }

  /** Register a newly paired device; returns the device row. */
  issue(now: number, label?: string): PairedDevice {
    const devices = this.read(now);
    const cleanLabel = label
      ?.replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 120);
    const device: PairedDevice = {
      id: randomBytes(16).toString("hex"),
      createdAt: now,
      expiresAt: now + PAIR_TOKEN_TTL_MS,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
    devices.push(device);
    this.write(devices);
    return device;
  }

  list(now: number): PairedDevice[] {
    return [...this.read(now)];
  }

  isActive(id: string, now: number): boolean {
    return this.read(now).some((device) => device.id === id);
  }

  revoke(id: string, now: number): boolean {
    const devices = this.read(now);
    const next = devices.filter((device) => device.id !== id);
    if (next.length === devices.length) return false;
    this.write(next);
    return true;
  }

  revokeAll(now: number): void {
    this.read(now);
    this.write([]);
  }
}
