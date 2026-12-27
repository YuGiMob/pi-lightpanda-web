import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { agentDir } from "./agent-dir.ts";
import {
  compareVersions,
  installedLightpandaVersion,
  latestLightpandaVersion,
  managedLightpandaPath,
  updateLightpanda,
  type LightpandaAdminOptions,
  type LightpandaScriptRunner,
  type LightpandaSettings,
  type LightpandaSpawn,
} from "./lightpanda.ts";
import { loadLightpandaSettings } from "./settings.ts";

const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const STATUS_KEY = "lightpanda-update";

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

export interface LightpandaCommandDeps {
  settings?: LightpandaSettings | null;
  stateFile?: string;
  scriptRunner?: LightpandaScriptRunner;
  spawn?: LightpandaSpawn;
  nowMs?: number;
  maxAgeMs?: number;
  force?: boolean;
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
  return `Lightpanda ${version} available — /lightpanda update`;
}

function externallyConfigured(options: LightpandaUpdateCheckOptions): boolean {
  if (options.command?.length || options.settings?.command?.length) return true;
  const configured =
    options.binaryPath ?? options.settings?.binaryPath ?? process.env.PI_LIGHTPANDA_BIN?.trim();
  return Boolean(configured);
}

function manualRendererMessage(installed: string | null, latest: string | null): string {
  return (
    `Lightpanda installed ${installed ?? "unknown"}, latest ${latest ?? "unknown"}. ` +
    "This renderer is configured outside the managed install and must be updated manually."
  );
}

function reportNonUpdateOutcome(
  ctx: ExtensionCommandContext,
  result: LightpandaUpdateCheckResult,
  options: LightpandaUpdateCheckOptions,
  latestFailureMessage: (installed: string | null) => string,
  latestFirst = false,
): boolean {
  if (!result.managed) {
    if (result.installed || result.latest || externallyConfigured(options)) {
      ctx.ui.notify(manualRendererMessage(result.installed, result.latest), "info");
    } else {
      ctx.ui.notify("Lightpanda is not installed.", "error");
    }
    return true;
  }
  if (latestFirst && !result.latest) {
    ctx.ui.notify(latestFailureMessage(result.installed), "error");
    return true;
  }
  if (!result.installed) {
    ctx.ui.notify(
      result.latest
        ? `Lightpanda is not installed. Latest stable version is ${result.latest}.`
        : "Lightpanda is not installed.",
      "error",
    );
    return true;
  }
  if (!result.latest) {
    ctx.ui.notify(latestFailureMessage(result.installed), "error");
    return true;
  }
  return false;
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
    ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  ui.setStatus(STATUS_KEY, availableStatus(result.latest));
  const file = stateFilePath(options);
  const stored = await readUpdateState(file);
  if (stored?.notified === result.latest) return;
  ui.notify(
    `Lightpanda ${result.latest} is available (installed ${result.installed}). ` +
      "Run /lightpanda update to install it.",
    "info",
  );
  const now = options.nowMs ?? Date.now();
  await writeUpdateState(file, {
    checkedAt: stored?.checkedAt ?? now,
    latest: result.latest,
    notified: result.latest,
  });
}

async function performLightpandaUpdate(
  ctx: ExtensionCommandContext,
  version: string,
  options: LightpandaUpdateCheckOptions,
): Promise<void> {
  ctx.ui.setStatus(STATUS_KEY, `Updating Lightpanda to ${version}...`);
  const result = await updateLightpanda({
    settings: options.settings,
    spawn: options.spawn,
    scriptRunner: options.scriptRunner,
    targetVersion: version,
  });
  ctx.ui.setStatus(STATUS_KEY, undefined);
  if (result.ok) {
    ctx.ui.notify(`Lightpanda updated to ${version}.`, "info");
    return;
  }
  ctx.ui.notify(`Lightpanda update failed: ${result.error}`, "error");
  ctx.ui.setStatus(STATUS_KEY, availableStatus(version));
}

async function handleStatus(
  ctx: ExtensionCommandContext,
  options: LightpandaUpdateCheckOptions,
): Promise<void> {
  const result = await checkLightpandaUpdate(options);
  if (
    reportNonUpdateOutcome(
      ctx,
      result,
      options,
      (installed) => `Lightpanda ${installed} is installed; could not check the latest stable version.`,
    )
  ) {
    return;
  }
  if (!result.installed || !result.latest) return;
  if (result.updateAvailable) {
    const confirmed = await ctx.ui.confirm(
      "Lightpanda update",
      `Lightpanda update: installed ${result.installed}, latest ${result.latest}. Do you want to update now?`,
    );
    if (confirmed) await performLightpandaUpdate(ctx, result.latest, options);
    return;
  }
  ctx.ui.setStatus(STATUS_KEY, undefined);
  ctx.ui.notify(`Lightpanda ${result.installed} is up to date.`, "info");
}

async function handleCheck(
  ctx: ExtensionCommandContext,
  options: LightpandaUpdateCheckOptions,
): Promise<void> {
  const result = await checkLightpandaUpdate({ ...options, force: true });
  if (
    reportNonUpdateOutcome(
      ctx,
      result,
      options,
      () => "Could not fetch the latest stable Lightpanda version.",
    )
  ) {
    return;
  }
  if (result.updateAvailable) {
    ctx.ui.notify(
      `Lightpanda ${result.latest} is available (installed ${result.installed}). ` +
        "Run /lightpanda update to update.",
      "info",
    );
    return;
  }
  ctx.ui.setStatus(STATUS_KEY, undefined);
  ctx.ui.notify(`Lightpanda ${result.installed} is up to date.`, "info");
}

async function handleUpdate(
  ctx: ExtensionCommandContext,
  options: LightpandaUpdateCheckOptions,
): Promise<void> {
  const checkOptions = { ...options, force: options.force ?? true };
  const result = await checkLightpandaUpdate(checkOptions);
  if (
    reportNonUpdateOutcome(
      ctx,
      result,
      checkOptions,
      () => "Could not fetch the latest stable Lightpanda version.",
      true,
    )
  ) {
    return;
  }
  if (!result.installed || !result.latest) return;
  if (!result.updateAvailable) {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    ctx.ui.notify(`Lightpanda ${result.installed} is up to date.`, "info");
    return;
  }
  await performLightpandaUpdate(ctx, result.latest, checkOptions);
}

export async function runLightpandaCommand(
  args: string,
  ctx: ExtensionCommandContext,
  deps: LightpandaCommandDeps = {},
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/lightpanda requires interactive mode", "error");
    return;
  }
  const tokens = (args ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length > 1) {
    ctx.ui.notify(
      `Unknown argument: ${tokens.join(" ")}. Usage: /lightpanda [status|check|update]`,
      "error",
    );
    return;
  }
  const subcommand = (tokens[0] ?? "status").toLowerCase();
  if (subcommand !== "status" && subcommand !== "check" && subcommand !== "update") {
    ctx.ui.notify(
      `Unknown argument: ${tokens[0]}. Usage: /lightpanda [status|check|update]`,
      "error",
    );
    return;
  }
  const settings =
    deps.settings !== undefined
      ? deps.settings
      : await loadLightpandaSettings(ctx.cwd).catch(() => null);
  const options: LightpandaUpdateCheckOptions = {
    settings,
    stateFile: deps.stateFile,
    scriptRunner: deps.scriptRunner,
    spawn: deps.spawn,
    nowMs: deps.nowMs,
    maxAgeMs: deps.maxAgeMs,
    force: deps.force,
  };
  if (subcommand === "status") {
    await handleStatus(ctx, options);
    return;
  }
  if (subcommand === "check") {
    await handleCheck(ctx, options);
    return;
  }
  await handleUpdate(ctx, options);
}
