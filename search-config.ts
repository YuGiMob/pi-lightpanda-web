import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text } from "@earendil-works/pi-tui";
import type { Component, SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";
import { agentDir } from "./agent-dir.ts";
import { DEFAULT_ENGINE_NAMES, TEXT_ENGINES } from "./engines.ts";
import { updateLightpanda, type LightpandaSettings, type LightpandaUpdateResult } from "./lightpanda.ts";
import {
  LIGHTPANDA_UPDATE_STATUS_KEY,
  checkLightpandaUpdate,
  type LightpandaUpdateCheckResult,
} from "./lightpanda-update.ts";
import { loadLightpandaSettings, loadSearchSettings } from "./settings.ts";

const ENGINE_LABELS: Record<string, string> = {
  yep: "Yep",
  brave: "Brave",
  yahoo: "Yahoo",
  ecosia: "Ecosia",
};

const ENGINE_HINTS: Record<string, string> = {
  yep: "On by default. Yep's own index (Ahrefs), rendered locally with Lightpanda; it may serve a bot challenge from some networks.",
  brave: "On by default. Brave's independent index, rendered locally with Lightpanda; Brave may serve a challenge page from some networks.",
  yahoo: "Opt-in. Yahoo's result page, rendered locally with Lightpanda.",
  ecosia: "Opt-in. Ecosia's result page, rendered locally with Lightpanda; Cloudflare challenges it from some networks.",
};

const ENGINE_SETTING_PATHS = [
  ["piLightpanda", "engines"],
  ["webSearch", "engines"],
] as const;

export interface SearchConfig {
  engines: string[];
  file: string;
}

export interface SearchConfigDraft {
  engines: Set<string>;
}

export interface SearchConfigDeps {
  loadLightpandaSettings?: typeof loadLightpandaSettings;
  checkLightpandaUpdate?: typeof checkLightpandaUpdate;
  updateLightpanda?: typeof updateLightpanda;
}

export function toggleSearchConfig(draft: SearchConfigDraft, id: string, value: string): boolean {
  if (id === "reset") {
    draft.engines = new Set(DEFAULT_ENGINE_NAMES);
    return true;
  }
  if (value === "on") {
    draft.engines.add(id);
    return true;
  }
  if (draft.engines.size === 1 && draft.engines.has(id)) return false;
  draft.engines.delete(id);
  return true;
}

function knownEngineNames(): Set<string> {
  return new Set(TEXT_ENGINES.map((engine) => engine.name));
}

export async function readSearchConfig(cwd?: string): Promise<SearchConfig> {
  const { engines, sourceFile } = await loadSearchSettings(cwd);
  const known = knownEngineNames();
  const listed = (engines ?? [])
    .map((name) => name.trim().toLowerCase())
    .filter((name) => known.has(name));
  const names = listed.length ? [...new Set(listed)] : [...DEFAULT_ENGINE_NAMES];
  if (sourceFile) return { engines: names, file: sourceFile };
  const base = agentDir();
  if (!base) throw new Error("could not resolve the pi agent directory");
  return { engines: names, file: join(base, "settings.json") };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readSettingsObject(file: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const data = JSON.parse(raw) as unknown;
  if (!isRecord(data)) throw new Error(`${file} is not a JSON object`);
  return data;
}

async function writeSettingsObject(file: string, data: Record<string, unknown>): Promise<void> {
  const temporary = `${file}.tmp.${process.pid}`;
  let mode: number | undefined;
  try {
    mode = (await stat(file)).mode & 0o777;
  } catch {}
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, mode === undefined ? {} : { mode });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function setSettingValue(
  data: Record<string, unknown>,
  paths: readonly (readonly [string, string])[],
  value: unknown,
): void {
  let updated = false;
  for (const [section, key] of paths) {
    const sectionValue = data[section];
    if (isRecord(sectionValue) && key in sectionValue) {
      sectionValue[key] = value;
      updated = true;
    }
  }
  if (updated) return;
  const [section, key] = paths[paths.length - 1];
  const sectionValue = data[section];
  if (isRecord(sectionValue)) sectionValue[key] = value;
  else data[section] = { [key]: value };
}

export async function saveSearchConfig(
  file: string,
  config: { engines: string[] },
): Promise<void> {
  const data = await readSettingsObject(file);
  setSettingValue(data, ENGINE_SETTING_PATHS, config.engines);
  await writeSettingsObject(file, data);
}

function engineOrder(): string[] {
  const preferred = new Set<string>(DEFAULT_ENGINE_NAMES);
  return [
    ...DEFAULT_ENGINE_NAMES,
    ...TEXT_ENGINES.map((engine) => engine.name).filter((name) => !preferred.has(name)),
  ];
}

function settingsTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text) => {
      if (text === "on") return theme.fg("success", text);
      if (text === "off") return theme.fg("dim", text);
      return theme.fg("accent", text);
    },
    description: (text) => theme.fg("muted", text),
    cursor: theme.fg("accent", "> "),
    hint: (text) => theme.fg("dim", text),
  };
}

function rule(theme: Theme): Component {
  return {
    render: (width: number) => [theme.fg("border", "─".repeat(Math.max(1, width)))],
    invalidate: () => {},
  };
}

function manualRendererStatus(installed: string | null, latest: string | null): string {
  return (
    `Lightpanda installed ${installed ?? "unknown"}, latest ${latest ?? "unknown"}. ` +
    "This renderer is configured outside the managed install and must be updated manually."
  );
}

export async function openSearchConfig(ctx: ExtensionCommandContext, deps: SearchConfigDeps = {}): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/search-config requires interactive mode", "error");
    return;
  }
  const loadSettings = deps.loadLightpandaSettings ?? loadLightpandaSettings;
  const checkUpdate = deps.checkLightpandaUpdate ?? checkLightpandaUpdate;
  const updateBrowser = deps.updateLightpanda ?? updateLightpanda;
  let config: SearchConfig;
  let lightpandaSettings: LightpandaSettings | null = null;
  const loadLightpanda = async (): Promise<LightpandaSettings | null> => {
    try {
      return await loadSettings(ctx.cwd);
    } catch {
      return null;
    }
  };
  try {
    [config, lightpandaSettings] = await Promise.all([
      readSearchConfig(ctx.cwd),
      loadLightpanda(),
    ]);
  } catch (error) {
    ctx.ui.notify(`Search config: ${error instanceof Error ? error.message : String(error)}`, "error");
    return;
  }
  await ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) => {
      const draft: SearchConfigDraft = {
        engines: new Set(config.engines),
      };
      const engineNames = engineOrder();
      let list: SettingsList;
      const status = new Text("", 1, 0);
      let browserCheck: LightpandaUpdateCheckResult | null = null;
      let browserBusy = false;
      let browserActionText = "checking...";
      const setBrowserAction = (value: string) => {
        browserActionText = value;
        list.updateValue("lightpanda-update", value);
      };
      const renderStatus = (text: string, color: "dim" | "error" | "success") => {
        status.setText(theme.fg(color, text));
        tui.requestRender();
      };
      const persist = () => {
        void saveSearchConfig(config.file, { engines: [...draft.engines] })
          .then(
            () => status.setText(theme.fg("dim", `Saved to ${config.file}`)),
            (error: unknown) =>
              status.setText(theme.fg("error", `Save failed: ${error instanceof Error ? error.message : String(error)}`)),
          )
          .finally(() => tui.requestRender());
      };
      const applyBrowserRows = (result: LightpandaUpdateCheckResult | null, failed = false) => {
        if (lightpandaSettings?.enabled === false) {
          list.updateValue("lightpanda-status", "disabled");
          setBrowserAction("disabled");
          tui.requestRender();
          return;
        }
        if (failed || result === null) {
          list.updateValue("lightpanda-status", "check failed");
          setBrowserAction("check failed");
          tui.requestRender();
          return;
        }
        const { installed, latest, managed, updateAvailable } = result;
        if (!managed) {
          list.updateValue(
            "lightpanda-status",
            `${installed ?? "unknown"} (latest ${latest ?? "unknown"}) · custom`,
          );
          setBrowserAction("manual update only");
        } else if (!latest) {
          list.updateValue("lightpanda-status", installed ?? "not installed");
          setBrowserAction("check failed");
        } else if (!installed) {
          list.updateValue("lightpanda-status", "not installed");
          setBrowserAction("not installed");
        } else if (updateAvailable) {
          list.updateValue("lightpanda-status", `${installed} → ${latest}`);
          setBrowserAction(`update to ${latest}`);
        } else {
          list.updateValue("lightpanda-status", `${installed} (up to date)`);
          setBrowserAction("up to date");
        }
        tui.requestRender();
      };
      const items: SettingItem[] = [
        ...engineNames.map((name) => ({
          id: name,
          label: ENGINE_LABELS[name] ?? name,
          currentValue: draft.engines.has(name) ? "on" : "off",
          values: ["on", "off"],
          description: ENGINE_HINTS[name] ?? "",
        })),
        {
          id: "reset",
          label: "Reset",
          currentValue: "defaults",
          values: ["defaults"],
          description: `Enable ${DEFAULT_ENGINE_NAMES.join(", ")}.`,
        },
        {
          id: "lightpanda-status",
          label: "Lightpanda browser",
          currentValue: "checking...",
          description:
            "Installed Lightpanda version and the newest stable release. The browser powers web_fetch and web_search.",
        },
        {
          id: "lightpanda-update",
          label: "Update Lightpanda",
          currentValue: "checking...",
          values: ["run"],
          description:
            "Pressing Enter checks for a newer stable release and installs it into the managed install; custom renderers must be updated manually.",
        },
      ];
      const syncRows = () => {
        for (const name of engineNames) {
          list.updateValue(name, draft.engines.has(name) ? "on" : "off");
        }
      };
      const performUpdate = async (version: string) => {
        setBrowserAction("updating...");
        renderStatus(`Updating Lightpanda to ${version}...`, "dim");
        let result: LightpandaUpdateResult;
        try {
          result = await updateBrowser({ settings: lightpandaSettings, targetVersion: version });
        } catch (error) {
          result = {
            ok: false,
            version: null,
            path: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (result.ok) {
          ctx.ui.setStatus(LIGHTPANDA_UPDATE_STATUS_KEY, undefined);
          renderStatus(`Lightpanda updated to ${result.version ?? version}.`, "success");
        } else {
          renderStatus(`Lightpanda update failed: ${result.error}`, "error");
        }
        try {
          const refreshed = await checkUpdate({ settings: lightpandaSettings });
          browserCheck = refreshed;
          applyBrowserRows(refreshed);
        } catch {
          browserCheck = null;
          applyBrowserRows(null, true);
        }
      };
      const forceCheckAndAct = async () => {
        let fresh: LightpandaUpdateCheckResult;
        try {
          fresh = await checkUpdate({ settings: lightpandaSettings, force: true });
        } catch {
          browserCheck = null;
          applyBrowserRows(null, true);
          renderStatus("Could not check for a Lightpanda update.", "error");
          return;
        }
        browserCheck = fresh;
        applyBrowserRows(fresh);
        if (!fresh.managed) {
          renderStatus(manualRendererStatus(fresh.installed, fresh.latest), "dim");
          return;
        }
        if (!fresh.installed) {
          renderStatus("Lightpanda is not installed.", "error");
          return;
        }
        if (!fresh.latest) {
          renderStatus("Could not fetch the latest stable Lightpanda version.", "error");
          return;
        }
        if (!fresh.updateAvailable) {
          renderStatus(`Lightpanda ${fresh.installed} is up to date.`, "success");
          return;
        }
        await performUpdate(fresh.latest);
      };
      const runBrowserAction = async () => {
        if (browserBusy) return;
        if (lightpandaSettings?.enabled === false) {
          applyBrowserRows(browserCheck);
          renderStatus("Lightpanda is disabled.", "error");
          return;
        }
        const current = browserCheck;
        if (current && !current.managed) {
          applyBrowserRows(current);
          renderStatus(manualRendererStatus(current.installed, current.latest), "dim");
          return;
        }
        if (current?.managed && current.installed && current.latest && current.updateAvailable) {
          browserBusy = true;
          try {
            await performUpdate(current.latest);
          } finally {
            browserBusy = false;
          }
          return;
        }
        if (current?.managed && !current.installed) {
          applyBrowserRows(current);
          renderStatus("Lightpanda is not installed.", "error");
          return;
        }
        if (current) applyBrowserRows(current);
        browserBusy = true;
        try {
          await forceCheckAndAct();
        } finally {
          browserBusy = false;
        }
      };
      const onChange = (id: string, value: string) => {
        if (id === "lightpanda-status") return;
        if (id === "lightpanda-update") {
          setBrowserAction(browserActionText);
          tui.requestRender();
          void runBrowserAction();
          return;
        }
        if (!toggleSearchConfig(draft, id, value)) {
          list.updateValue(id, "on");
          tui.requestRender();
          return;
        }
        syncRows();
        persist();
      };
      list = new SettingsList(items, items.length, settingsTheme(theme), onChange, () => done());
      const container = new Container();
      container.addChild(rule(theme));
      container.addChild(new Text(theme.fg("accent", theme.bold("Search config")), 1, 0));
      container.addChild(
        new Text(
          theme.fg("dim", "Applies to web_search engines and the local Lightpanda browser; at least one engine stays on."),
          1,
          0,
        ),
      );
      container.addChild(list);
      container.addChild(status);
      container.addChild(rule(theme));
      const runInitialCheck = async () => {
        if (lightpandaSettings?.enabled === false) {
          applyBrowserRows(null);
          return;
        }
        browserBusy = true;
        try {
          const result = await checkUpdate({ settings: lightpandaSettings });
          browserCheck = result;
          applyBrowserRows(result);
        } catch {
          browserCheck = null;
          applyBrowserRows(null, true);
        } finally {
          browserBusy = false;
          tui.requestRender();
        }
      };
      void runInitialCheck();
      return {
        render: (width: number) => container.render(width),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => {
          list.handleInput(data);
          tui.requestRender();
        },
      };
    },
    { overlay: true, overlayOptions: { anchor: "center", width: "70%", minWidth: 56, maxHeight: "80%" } },
  );
}
