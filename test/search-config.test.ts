import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openSearchConfig,
  readSearchConfig,
  saveSearchConfig,
  toggleSearchConfig,
  type SearchConfigDeps,
} from "../search-config.ts";
import type { LightpandaSettings, LightpandaUpdateResult } from "../lightpanda.ts";
import {
  LIGHTPANDA_UPDATE_STATUS_KEY,
  type LightpandaUpdateCheckResult,
} from "../lightpanda-update.ts";
import { DEFAULT_ENGINE_NAMES } from "../engines.ts";

let root: string;
const initialAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-lightpanda-search-config-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(async () => {
  if (initialAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = initialAgentDir;
  await rm(root, { recursive: true, force: true });
});

describe("search config reads", () => {
  it("defaults to the local Lightpanda engines", async () => {
    const config = await readSearchConfig();
    expect(config.engines).toEqual([...DEFAULT_ENGINE_NAMES]);
    expect(config.file).toBe(join(root, "agent", "settings.json"));
  });

  it("reads explicit values and reports the file that set them", async () => {
    const project = join(root, "project");
    const projectFile = join(project, ".pi", "settings.json");
    await mkdir(join(project, ".pi"), { recursive: true });
    await writeFile(projectFile, JSON.stringify({ webSearch: { engines: ["yahoo", "ecosia"] } }));
    const config = await readSearchConfig(project);
    expect(config.engines).toEqual(["yahoo", "ecosia"]);
    expect(config.file).toBe(projectFile);
  });

  it("ignores unknown names and keeps the default sweep", async () => {
    const file = join(root, "agent", "settings.json");
    await mkdir(join(root, "agent"), { recursive: true });
    await writeFile(file, JSON.stringify({ webSearch: { engines: ["nope"] } }));
    const config = await readSearchConfig();
    expect(config.engines).toEqual([...DEFAULT_ENGINE_NAMES]);
    expect(config.file).toBe(file);
  });

  it("dedupes repeated names", async () => {
    const file = join(root, "agent", "settings.json");
    await mkdir(join(root, "agent"), { recursive: true });
    await writeFile(file, JSON.stringify({ webSearch: { engines: ["yep", "YEP", "yahoo"] } }));
    const config = await readSearchConfig();
    expect(config.engines).toEqual(["yep", "yahoo"]);
  });
});

describe("search config writes", () => {
  it("creates webSearch.engines in the global settings file", async () => {
    const config = await readSearchConfig();
    await saveSearchConfig(config.file, { engines: ["yep", "yahoo", "ecosia"] });
    const saved = JSON.parse(await readFile(config.file, "utf-8"));
    expect(saved).toEqual({ webSearch: { engines: ["yep", "yahoo", "ecosia"] } });
    const reread = await readSearchConfig();
    expect(reread.engines).toEqual(["yep", "yahoo", "ecosia"]);
  });

  it("preserves other settings and updates an existing engines list", async () => {
    const file = join(root, "agent", "settings.json");
    await mkdir(join(root, "agent"), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ theme: "dark", piLightpanda: { maxResults: 9, engines: ["yep"] } }),
    );
    await saveSearchConfig(file, { engines: ["yahoo"] });
    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual({
      theme: "dark",
      piLightpanda: { maxResults: 9, engines: ["yahoo"] },
    });
  });

  it("writes to the project file when it overrides search settings", async () => {
    const project = join(root, "project");
    const projectFile = join(project, ".pi", "settings.json");
    await mkdir(join(project, ".pi"), { recursive: true });
    await writeFile(projectFile, JSON.stringify({ webSearch: { engines: ["yep"] } }));
    const config = await readSearchConfig(project);
    await saveSearchConfig(config.file, { engines: ["yep", "ecosia"] });
    expect(JSON.parse(await readFile(projectFile, "utf-8"))).toEqual({
      webSearch: { engines: ["yep", "ecosia"] },
    });
  });

  it("refuses to overwrite a settings file that is not valid JSON", async () => {
    const file = join(root, "agent", "settings.json");
    await mkdir(join(root, "agent"), { recursive: true });
    await writeFile(file, "not json");
    await expect(saveSearchConfig(file, { engines: ["yep"] })).rejects.toThrow();
    expect(await readFile(file, "utf-8")).toBe("not json");
  });
});

describe("search config toggles", () => {
  it("enables and disables engines", () => {
    const draft = { engines: new Set(["yep", "yahoo"]) };
    expect(toggleSearchConfig(draft, "ecosia", "on")).toBe(true);
    expect([...draft.engines]).toEqual(["yep", "yahoo", "ecosia"]);
    expect(toggleSearchConfig(draft, "yahoo", "off")).toBe(true);
    expect([...draft.engines]).toEqual(["yep", "ecosia"]);
  });

  it("refuses to turn off the last engine", () => {
    const draft = { engines: new Set(["yep"]) };
    expect(toggleSearchConfig(draft, "yep", "off")).toBe(false);
    expect([...draft.engines]).toEqual(["yep"]);
  });

  it("resets to the shipped defaults", () => {
    const draft = { engines: new Set(["ecosia"] ) };
    expect(toggleSearchConfig(draft, "reset", "defaults")).toBe(true);
    expect([...draft.engines]).toEqual([...DEFAULT_ENGINE_NAMES]);
  });
});

describe("search config command", () => {
  const MANAGED_SETTINGS: LightpandaSettings = { enabled: true, binaryPath: null, command: null };

  function checkResult(overrides: Partial<LightpandaUpdateCheckResult> = {}): LightpandaUpdateCheckResult {
    return {
      installed: "1.0.4",
      latest: "1.0.11",
      managed: true,
      updateAvailable: true,
      ...overrides,
    };
  }

  function updateSuccess(version = "1.0.11"): LightpandaUpdateResult {
    return { ok: true, version, path: "/managed/lightpanda", error: "" };
  }

  function updateFailure(error: string): LightpandaUpdateResult {
    return { ok: false, version: null, path: null, error };
  }

  async function settle(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  interface OverlayHandle {
    component: { render(width: number): string[]; handleInput?: (data: string) => void };
    render: () => string;
    setStatus: ReturnType<typeof vi.fn>;
  }

  async function openOverlay(deps: SearchConfigDeps): Promise<OverlayHandle> {
    const requestRender = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const holder: { component: OverlayHandle["component"] | null } = { component: null };
    const custom = (
      factory: (
        tui: unknown,
        theme: unknown,
        keybindings: unknown,
        done: (result: unknown) => void,
      ) => unknown,
    ) => {
      holder.component = factory(
        { requestRender },
        { fg: (_color: string, text: string) => text, bold: (text: string) => text },
        {},
        () => {},
      ) as OverlayHandle["component"];
      return Promise.resolve();
    };
    await openSearchConfig(
      { mode: "tui", cwd: root, ui: { custom, notify, setStatus } } as never,
      deps,
    );
    if (!holder.component) throw new Error("overlay component was not created");
    const overlay = holder.component;
    return {
      component: overlay,
      render: () => overlay.render(120).join("\n"),
      setStatus,
    };
  }

  async function pressUpdateRow(overlay: OverlayHandle): Promise<void> {
    for (let i = 0; i < 6; i++) overlay.component.handleInput?.("\x1b[B");
    overlay.component.handleInput?.("\r");
    await settle();
  }

  function squash(text: string): string {
    return text.replace(/\s+/g, " ");
  }

  it("requires interactive mode", async () => {
    const notify = vi.fn();
    await openSearchConfig({ mode: "json", cwd: root, ui: { notify } } as never);
    expect(notify).toHaveBeenCalledWith("/search-config requires interactive mode", "error");
  });

  it("renders the engines", async () => {
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate: async () =>
        checkResult({ installed: "1.0.11", updateAvailable: false }),
      updateLightpanda: async () => updateSuccess(),
    });
    await settle();
    const text = overlay.render();
    expect(text).toMatch(/Yep\s+on/);
    expect(text).toMatch(/Brave\s+on/);
    expect(text).toMatch(/Yahoo\s+off/);
    expect(text).toMatch(/Ecosia\s+off/);
  });

  it("renders the Lightpanda status and update rows when an update is available", async () => {
    const checkLightpandaUpdate = vi.fn(async () => checkResult());
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate,
      updateLightpanda: vi.fn(),
    });
    await settle();
    const text = overlay.render();
    expect(text).toContain("Lightpanda browser");
    expect(text).toContain("Update Lightpanda");
    expect(text).toContain("1.0.4 → 1.0.11");
    expect(text).toContain("update to 1.0.11");
    expect(checkLightpandaUpdate).toHaveBeenCalledWith({ settings: MANAGED_SETTINGS });
  });

  it("renders up-to-date and custom renderer states", async () => {
    const upToDate = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate: async () =>
        checkResult({ installed: "1.0.11", latest: "1.0.11", updateAvailable: false }),
      updateLightpanda: vi.fn(),
    });
    await settle();
    expect(upToDate.render()).toContain("1.0.11 (up to date)");
    expect(upToDate.render()).toContain("up to date");

    const custom = await openOverlay({
      loadLightpandaSettings: async () => ({
        enabled: true,
        binaryPath: "/opt/lightpanda",
        command: null,
      }),
      checkLightpandaUpdate: async () =>
        checkResult({ installed: "1.0.4", latest: "1.0.11", managed: false, updateAvailable: true }),
      updateLightpanda: vi.fn(),
    });
    await settle();
    const text = custom.render();
    expect(text).toContain("1.0.4 (latest 1.0.11) · custom");
    expect(text).toContain("manual update only");
  });

  it("updates the managed browser from the update row and clears the footer status", async () => {
    let updated = false;
    const checkLightpandaUpdate = vi.fn(async () =>
      updated
        ? checkResult({ installed: "1.0.11", latest: "1.0.11", updateAvailable: false })
        : checkResult(),
    );
    const updateLightpanda = vi.fn(async () => {
      updated = true;
      return updateSuccess();
    });
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate,
      updateLightpanda,
    });
    await settle();
    await pressUpdateRow(overlay);
    expect(updateLightpanda).toHaveBeenCalledWith({
      settings: MANAGED_SETTINGS,
      targetVersion: "1.0.11",
    });
    expect(checkLightpandaUpdate).toHaveBeenLastCalledWith({ settings: MANAGED_SETTINGS });
    expect(overlay.setStatus).toHaveBeenCalledWith(LIGHTPANDA_UPDATE_STATUS_KEY, undefined);
    const text = overlay.render();
    expect(squash(text)).toContain("Lightpanda updated to 1.0.11.");
    expect(text).toContain("1.0.11 (up to date)");
  });

  it("forces a fresh check when up to date and updates if a newer release appears", async () => {
    let calls = 0;
    const checkLightpandaUpdate = vi.fn(async (options: { force?: boolean } = {}) => {
      calls++;
      if (options.force) {
        return checkResult({ installed: "1.0.11", latest: "1.0.12", updateAvailable: true });
      }
      if (calls === 1) {
        return checkResult({ installed: "1.0.11", latest: "1.0.11", updateAvailable: false });
      }
      return checkResult({ installed: "1.0.12", latest: "1.0.12", updateAvailable: false });
    });
    const updateLightpanda = vi.fn(async () => updateSuccess("1.0.12"));
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate,
      updateLightpanda,
    });
    await settle();
    await pressUpdateRow(overlay);
    expect(checkLightpandaUpdate).toHaveBeenNthCalledWith(2, {
      settings: MANAGED_SETTINGS,
      force: true,
    });
    expect(updateLightpanda).toHaveBeenCalledWith({
      settings: MANAGED_SETTINGS,
      targetVersion: "1.0.12",
    });
    expect(squash(overlay.render())).toContain("Lightpanda updated to 1.0.12.");
  });

  it("never updates a custom renderer from the update row", async () => {
    const updateLightpanda = vi.fn(async () => updateSuccess());
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => ({
        enabled: true,
        binaryPath: "/opt/lightpanda",
        command: null,
      }),
      checkLightpandaUpdate: async () =>
        checkResult({ installed: "1.0.4", latest: "1.0.11", managed: false, updateAvailable: true }),
      updateLightpanda,
    });
    await settle();
    await pressUpdateRow(overlay);
    expect(updateLightpanda).not.toHaveBeenCalled();
    const text = overlay.render();
    expect(text).toContain("manual update only");
    const squashed = squash(text);
    expect(squashed).toContain("installed 1.0.4");
    expect(squashed).toContain("latest 1.0.11");
    expect(squashed).toContain("must be updated manually");
  });

  it("reports update failures and keeps the available update", async () => {
    const checkLightpandaUpdate = vi.fn(async () => checkResult());
    const updateLightpanda = vi.fn(async () => updateFailure("checksum mismatch"));
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => MANAGED_SETTINGS,
      checkLightpandaUpdate,
      updateLightpanda,
    });
    await settle();
    await pressUpdateRow(overlay);
    expect(overlay.setStatus).not.toHaveBeenCalled();
    const text = overlay.render();
    expect(squash(text)).toContain("Lightpanda update failed: checksum mismatch");
    expect(text).toContain("update to 1.0.11");
  });

  it("shows disabled browser rows and refuses to update when Lightpanda is disabled", async () => {
    const updateLightpanda = vi.fn(async () => updateSuccess());
    const checkLightpandaUpdate = vi.fn();
    const overlay = await openOverlay({
      loadLightpandaSettings: async () => ({ enabled: false, binaryPath: null, command: null }),
      checkLightpandaUpdate,
      updateLightpanda,
    });
    await settle();
    expect(checkLightpandaUpdate).not.toHaveBeenCalled();
    const initial = overlay.render();
    expect(initial).toMatch(/Lightpanda browser\s+disabled/);
    expect(initial).toMatch(/Update Lightpanda\s+disabled/);
    await pressUpdateRow(overlay);
    expect(updateLightpanda).not.toHaveBeenCalled();
    const text = overlay.render();
    expect(squash(text)).toContain("Lightpanda is disabled.");
    expect(text).toMatch(/Lightpanda browser\s+disabled/);
    expect(text).toMatch(/Update Lightpanda\s+disabled/);
  });
});
