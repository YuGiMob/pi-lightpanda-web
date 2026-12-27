import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentDir } from "./agent-dir.ts";
import {
  compareVersions,
  installedLightpandaVersion,
  latestLightpandaVersion,
  managedLightpandaPath,
  type LightpandaAdminOptions,
} from "./lightpanda.ts";

const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const LIGHTPANDA_UPDATE_STATUS_KEY = "lightpanda-update";

export interface LightpandaUpdateState {
  checkedAt: number;
  latest: string | null;
  notified: string | null;
}

export interface LightpandaUpdateCheckOptions extends LightpandaAdminOptions {
  stateFile?: string;
  nowMs?: number;
  maxAgeMs?: number;
  force?: boolean;
}

export interface LightpandaUpdateCheckResult {
  installed: string | null;
  latest: string | null;
  managed: boolean;
  updateAvailable: boolean;
}

export interface LightpandaUpdateUi {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
}

function stateFilePath(options: { stateFile?: string }): string {
  if (options.stateFile) return options.stateFile;
  const base = agentDir();
  return join(base || tmpdir(), "pi-lightpanda-update.json");
}

function normalizeState(value: unknown): LightpandaUpdateState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const checkedAt = record.checkedAt;
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return null;
  const latest =
    typeof record.latest === "string" && record.latest.trim().length > 0
      ? record.latest.trim()
      : null;
  const notified =
    typeof record.notified === "string" && record.notified.trim().length > 0
      ? record.notified.trim()
      : null;
  return { checkedAt, latest, notified };
}

async function readUpdateState(file: string): Promise<LightpandaUpdateState | null> {
  try {
    const raw = await readFile(file, "utf-8");
    return normalizeState(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeUpdateState(file: string, state: LightpandaUpdateState): Promise<void> {
  const temporary = `${file}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function cachedLatest(
  state: LightpandaUpdateState | null,
  now: number,
  maxAgeMs: number,
): string | null {
  if (!state || !state.latest) return null;
  if (now - state.checkedAt >= maxAgeMs) return null;
  return state.latest;
}

export async function checkLightpandaUpdate(
  options: LightpandaUpdateCheckOptions = {},
): Promise<LightpandaUpdateCheckResult> {
  const file = stateFilePath(options);
  const now = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? UPDATE_CHECK_TTL_MS;
  const stored = await readUpdateState(file);
  let latest = options.force ? null : cachedLatest(stored, now, maxAgeMs);
  if (latest === null) {
    const resolved = await latestLightpandaVersion(options);
    if (resolved) {
      latest = resolved;
      await writeUpdateState(file, {
        checkedAt: now,
        latest: resolved,
        notified: stored?.notified ?? null,
      });
    }
  }
  const installed = await installedLightpandaVersion(options);
  const managed = managedLightpandaPath(options) !== null;
  const updateAvailable = Boolean(
    installed && latest && compareVersions(latest, installed) > 0,
  );
  return { installed, latest, managed, updateAvailable };
}

function availableStatus(version: string): string {
  return `Lightpanda ${version} available — /search-config`;
}

export async function announceLightpandaUpdate(
  ui: LightpandaUpdateUi,
  options: LightpandaUpdateCheckOptions = {},
): Promise<void> {
  if (!managedLightpandaPath(options)) return;
  const result = await checkLightpandaUpdate(options);
  if (!result.managed) return;
  if (!result.installed || !result.latest) return;
  if (!result.updateAvailable) {
    ui.setStatus(LIGHTPANDA_UPDATE_STATUS_KEY, undefined);
    return;
  }
  ui.setStatus(LIGHTPANDA_UPDATE_STATUS_KEY, availableStatus(result.latest));
  const file = stateFilePath(options);
  const stored = await readUpdateState(file);
  if (stored?.notified === result.latest) return;
  ui.notify(
    `Lightpanda ${result.latest} is available (installed ${result.installed}). ` +
      "Open /search-config to update.",
    "info",
  );
  const now = options.nowMs ?? Date.now();
  await writeUpdateState(file, {
    checkedAt: stored?.checkedAt ?? now,
    latest: result.latest,
    notified: result.latest,
  });
}

