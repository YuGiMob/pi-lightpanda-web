import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  compareVersions,
  ensureLightpandaInstalled,
  installedLightpandaVersion,
  latestLightpandaVersion,
  managedLightpandaPath,
  parseLightpandaVersion,
  updateLightpanda,
  type LightpandaScriptResult,
  type LightpandaScriptRunner,
  type LightpandaSettings,
} from "../lightpanda.ts";
import {
  announceLightpandaUpdate,
  checkLightpandaUpdate,
  runLightpandaCommand,
  type LightpandaUpdateState,
  type LightpandaUpdateUi,
} from "../lightpanda-update.ts";
import { makeSpawn } from "./helpers.ts";

const MANAGED_SETTINGS: LightpandaSettings = { enabled: true, binaryPath: null, command: null };

let root: string;
let agent: string;
let dataHome: string;
let launcher: string;
const initialAgentDir = process.env.PI_CODING_AGENT_DIR;
const initialDataHome = process.env.XDG_DATA_HOME;
const initialBinary = process.env.PI_LIGHTPANDA_BIN;

function scriptResult(overrides: Partial<LightpandaScriptResult> = {}): LightpandaScriptResult {
  return {
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    cancelled: false,
    missing: false,
    ...overrides,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

function commandContext(
  options: { mode?: string; cwd?: string; confirm?: boolean } = {},
) {
  const notify = vi.fn((_message: string, _type?: "info" | "warning" | "error") => {});
  const setStatus = vi.fn((_key: string, _text: string | undefined) => {});
  const confirm = vi.fn(async (_title: string, _message: string) => options.confirm ?? true);
  const ctx = {
    mode: options.mode ?? "tui",
    cwd: options.cwd ?? root,
    ui: { notify, setStatus, confirm },
  } as unknown as ExtensionCommandContext;
  return { ctx, notify, setStatus, confirm };
}

async function readState(file: string): Promise<LightpandaUpdateState> {
  return JSON.parse(await readFile(file, "utf-8")) as LightpandaUpdateState;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-lightpanda-update-test-"));
  agent = join(root, "agent");
  dataHome = join(root, "data");
  const installDir = join(dataHome, "pi-lightpanda-web", "lightpanda");
  await mkdir(installDir, { recursive: true });
  launcher = join(installDir, "lightpanda-run");
  await writeFile(launcher, "#!/bin/sh\nexit 0\n");
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.XDG_DATA_HOME = dataHome;
  delete process.env.PI_LIGHTPANDA_BIN;
});

afterEach(async () => {
  if (initialAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = initialAgentDir;
  if (initialDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = initialDataHome;
  if (initialBinary === undefined) delete process.env.PI_LIGHTPANDA_BIN;
  else process.env.PI_LIGHTPANDA_BIN = initialBinary;
  await rm(root, { recursive: true, force: true });
});

describe("version parsing and comparison", () => {
  it("parses stable x.y.z versions from version output", () => {
    expect(parseLightpandaVersion("1.0.11")).toBe("1.0.11");
    expect(parseLightpandaVersion("Lightpanda 1.0.4\n")).toBe("1.0.4");
    expect(parseLightpandaVersion("v1.2.3")).toBe("1.2.3");
    expect(parseLightpandaVersion("no version here")).toBeNull();
    expect(parseLightpandaVersion("1.2.3.4")).toBeNull();
    expect(parseLightpandaVersion("")).toBeNull();
  });

  it("compares versions numerically", () => {
    expect(compareVersions("1.0.11", "1.0.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.4", "1.0.11")).toBeLessThan(0);
    expect(compareVersions("1.0.4", "1.0.4")).toBe(0);
    expect(compareVersions("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });
});

describe("installed and latest version probes", () => {
  it("runs the resolved launch command with version", async () => {
    const { spawnImpl, calls } = makeSpawn((call) => {
      if (call.args.at(-1) === "version") return { stdout: "Lightpanda 1.0.4\n", code: 0 };
      return { stdout: "", code: 1 };
    });
    expect(await installedLightpandaVersion({ binaryPath: "/custom/lightpanda", spawn: spawnImpl })).toBe("1.0.4");
    expect(calls).toEqual([{ binary: "/custom/lightpanda", args: ["version"] }]);
  });

  it("returns null for failures, timeouts and cancellations", async () => {
    const failed = makeSpawn(() => ({ code: 1, stderr: "boom" }));
    const missing = makeSpawn(() => ({ errorCode: "ENOENT" }));
    const hanging = makeSpawn(() => ({ neverClose: true }));
    const controller = new AbortController();
    controller.abort();
    expect(await installedLightpandaVersion({ binaryPath: "lp-fail", spawn: failed.spawnImpl })).toBeNull();
    expect(await installedLightpandaVersion({ binaryPath: "lp-missing", spawn: missing.spawnImpl })).toBeNull();
    expect(
      await installedLightpandaVersion({ binaryPath: "lp-hang", spawn: hanging.spawnImpl, timeoutMs: 20 }),
    ).toBeNull();
    expect(
      await installedLightpandaVersion({
        binaryPath: "lp-cancel",
        spawn: hanging.spawnImpl,
        signal: controller.signal,
        timeoutMs: 5000,
      }),
    ).toBeNull();
  });

  it("runs the installer with --latest-version and parses its output", async () => {
    const captured: { args: string[]; timeoutMs: number; signal?: AbortSignal }[] = [];
    const controller = new AbortController();
    const runner: LightpandaScriptRunner = async (args, options) => {
      captured.push({ args, timeoutMs: options.timeoutMs, signal: options.signal });
      return scriptResult({ stdout: "1.0.11\n" });
    };
    expect(await latestLightpandaVersion({ scriptRunner: runner, signal: controller.signal })).toBe("1.0.11");
    expect(captured).toEqual([{ args: ["--latest-version"], timeoutMs: 20_000, signal: controller.signal }]);
  });

  it("returns null when latest resolution fails", async () => {
    const cases: Partial<LightpandaScriptResult>[] = [
      { missing: true },
      { timedOut: true },
      { cancelled: true },
      { code: 1, stderr: "network failed" },
      { stdout: "nightly" },
    ];
    for (const failure of cases) {
      expect(
        await latestLightpandaVersion({ scriptRunner: async () => scriptResult(failure) }),
      ).toBeNull();
    }
    expect(
      await latestLightpandaVersion({
        scriptRunner: async () => {
          throw new Error("runner failed");
        },
      }),
    ).toBeNull();
  });
});

describe("managed install detection", () => {
  it("recognizes the default managed launcher", () => {
    expect(managedLightpandaPath({ settings: MANAGED_SETTINGS })).toBe(launcher);
    expect(managedLightpandaPath()).toBe(launcher);
  });

  it("returns null for custom binaries and command prefixes", () => {
    expect(managedLightpandaPath({ binaryPath: "/opt/lightpanda" })).toBeNull();
    expect(managedLightpandaPath({ settings: { enabled: true, binaryPath: "/opt/lightpanda", command: null } })).toBeNull();
    expect(managedLightpandaPath({ command: ["wsl.exe", "-e", launcher] })).toBeNull();
    expect(
      managedLightpandaPath({ settings: { enabled: true, binaryPath: null, command: ["docker", "run", "lp"] } }),
    ).toBeNull();
  });
});

describe("updateLightpanda", () => {
  it("runs the forced installer, clears probe cache and returns path and version", async () => {
    const cacheCommand = [`lp-update-cache-${root}`];
    const negative = makeSpawn(() => ({ code: 1 }));
    expect(await ensureLightpandaInstalled({ command: cacheCommand, spawn: negative.spawnImpl })).toBe(false);
    const healthy = makeSpawn((call) => {
      if (call.args.at(-1) === "version") return { stdout: "1.0.11\n", code: 0 };
      return { stdout: "", code: 1 };
    });
    const runnerCalls: { args: string[]; timeoutMs: number; signal?: AbortSignal }[] = [];
    const runner: LightpandaScriptRunner = async (args, options) => {
      runnerCalls.push({ args, timeoutMs: options.timeoutMs, signal: options.signal });
      return scriptResult({ stdout: `${launcher}\n` });
    };
    const result = await updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: runner,
      spawn: healthy.spawnImpl,
    });
    expect(result).toEqual({ ok: true, version: "1.0.11", path: launcher, error: "" });
    expect(runnerCalls[0].args).toEqual([
      "--force",
      "--no-configure",
      "--print-path",
      "--version=1.0.11",
    ]);
    expect(runnerCalls[0].timeoutMs).toBe(600_000);
    expect(await ensureLightpandaInstalled({ command: cacheCommand, spawn: healthy.spawnImpl })).toBe(true);
  });

  it("omits --version without a target and falls back to the target version", async () => {
    const captured: string[][] = [];
    const runner: LightpandaScriptRunner = async (args) => {
      captured.push(args);
      return scriptResult({ stdout: "" });
    };
    const failing = makeSpawn(() => ({ code: 1 }));
    const result = await updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: runner,
      spawn: failing.spawnImpl,
    });
    expect(result).toEqual({ ok: true, version: "1.0.11", path: null, error: "" });
    expect(captured[0]).toEqual(["--force", "--no-configure", "--print-path", "--version=1.0.11"]);
    const noTargetCaptured: string[][] = [];
    await updateLightpanda({
      scriptRunner: async (args) => {
        noTargetCaptured.push(args);
        return scriptResult({ stdout: "" });
      },
      spawn: failing.spawnImpl,
    });
    expect(noTargetCaptured[0]).toEqual(["--force", "--no-configure", "--print-path"]);
  });

  it("reports concise errors for failed installs", async () => {
    const failure = async (overrides: Partial<LightpandaScriptResult>, expected: string) => {
      const result = await updateLightpanda({
        targetVersion: "1.0.11",
        scriptRunner: async () => scriptResult(overrides),
      });
      expect(result.ok).toBe(false);
      expect(result.version).toBeNull();
      expect(result.path).toBeNull();
      expect(result.error).toBe(expected);
    };
    await failure({ timedOut: true }, "Lightpanda update timed out.");
    await failure({ cancelled: true }, "Lightpanda update cancelled.");
    await failure({ missing: true }, "Lightpanda installer script is not available.");
    await failure({ code: 3, stderr: "first line\nlast failure\n\n" }, "last failure");
    await failure({ code: 3, stderr: "", stdout: "stdout failure\n" }, "stdout failure");
    await failure({ code: 3, stderr: "", stdout: "" }, "Lightpanda installer exited with code 3.");
    const thrown = await updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: async () => {
        throw new Error("runner exploded");
      },
    });
    expect(thrown).toEqual({ ok: false, version: null, path: null, error: "runner exploded" });
  });

  it("prevents overlapping updates", async () => {
    const started = deferred();
    const release = deferred();
    let runnerCalls = 0;
    const runner: LightpandaScriptRunner = async () => {
      runnerCalls++;
      started.resolve();
      await release.promise;
      return scriptResult({ stdout: `${launcher}\n` });
    };
    const spawn = makeSpawn((call) => {
      if (call.args.at(-1) === "version") return { stdout: "1.0.11\n", code: 0 };
      return { stdout: "", code: 1 };
    });
    const first = updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: runner,
      spawn: spawn.spawnImpl,
    });
    await started.promise;
    const second = await updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: runner,
      spawn: spawn.spawnImpl,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toContain("already in progress");
    expect(runnerCalls).toBe(1);
    release.resolve();
    expect((await first).ok).toBe(true);
  });

  it("refuses to update while an install is in flight", async () => {
    const installStarted = deferred();
    const installRelease = deferred();
    const probe = makeSpawn(() => ({ code: 1 }));
    const installing = ensureLightpandaInstalled({
      spawn: probe.spawnImpl,
      installer: async () => {
        installStarted.resolve();
        await installRelease.promise;
        return false;
      },
    });
    await installStarted.promise;
    let runnerCalled = false;
    const result = await updateLightpanda({
      targetVersion: "1.0.11",
      scriptRunner: async () => {
        runnerCalled = true;
        return scriptResult({ stdout: `${launcher}\n` });
      },
      spawn: probe.spawnImpl,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("installation is already in progress");
    expect(runnerCalled).toBe(false);
    installRelease.resolve();
    expect(await installing).toBe(false);
  });

  it("rejects the default updater on native Windows", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const result = await updateLightpanda({ targetVersion: "1.0.11" });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("WSL2");
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
    }
  });
});

describe("update state cache and checks", () => {
  it("caches latest resolution for the 24 hour ttl and supports force", async () => {
    const stateFile = join(root, "state.json");
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const calls: string[][] = [];
    const runner: LightpandaScriptRunner = async (args) => {
      calls.push(args);
      return scriptResult({ stdout: "1.0.11\n" });
    };
    const base = {
      stateFile,
      scriptRunner: runner,
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
    };
    const first = await checkLightpandaUpdate({ ...base, nowMs: 1_000_000 });
    expect(first).toEqual({ installed: "1.0.4", latest: "1.0.11", managed: true, updateAvailable: true });
    expect(calls).toHaveLength(1);
    expect(await readState(stateFile)).toEqual({
      checkedAt: 1_000_000,
      latest: "1.0.11",
      notified: null,
    });
    expect((await readdir(root)).filter((name) => name.includes(".tmp."))).toHaveLength(0);
    const cached = await checkLightpandaUpdate({
      ...base,
      nowMs: 1_000_000 + 23 * 60 * 60 * 1000,
      scriptRunner: async () => {
        throw new Error("cache should be fresh");
      },
    });
    expect(cached.latest).toBe("1.0.11");
    const forced = await checkLightpandaUpdate({
      ...base,
      nowMs: 1_000_000 + 1_000,
      force: true,
      scriptRunner: async () => scriptResult({ stdout: "1.0.12\n" }),
    });
    expect(forced.latest).toBe("1.0.12");
    expect(forced.updateAvailable).toBe(true);
    calls.length = 0;
    const stale = await checkLightpandaUpdate({
      ...base,
      nowMs: 1_000_000 + 1_000 + 24 * 60 * 60 * 1000,
    });
    expect(stale.latest).toBe("1.0.11");
    expect(calls).toHaveLength(1);
  });

  it("writes cache updates only when latest resolution succeeds", async () => {
    const stateFile = join(root, "state.json");
    const initial: LightpandaUpdateState = { checkedAt: 1, latest: "1.0.9", notified: "1.0.9" };
    await writeFile(stateFile, JSON.stringify(initial));
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const failed = await checkLightpandaUpdate({
      stateFile,
      scriptRunner: async () => scriptResult({ code: 1, stderr: "network down" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 100_000_000,
    });
    expect(failed.latest).toBeNull();
    expect(failed.updateAvailable).toBe(false);
    expect(await readState(stateFile)).toEqual(initial);
    const refreshed = await checkLightpandaUpdate({
      stateFile,
      scriptRunner: async () => scriptResult({ stdout: "1.0.11\n" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 100_000_000,
      force: true,
    });
    expect(refreshed.latest).toBe("1.0.11");
    expect(await readState(stateFile)).toEqual({
      checkedAt: 100_000_000,
      latest: "1.0.11",
      notified: "1.0.9",
    });
  });

  it("tolerates malformed state and write failures", async () => {
    const stateFile = join(root, "state.json");
    await writeFile(stateFile, "not json");
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const runner: LightpandaScriptRunner = async () => scriptResult({ stdout: "1.0.11\n" });
    const result = await checkLightpandaUpdate({
      stateFile,
      scriptRunner: runner,
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 50,
    });
    expect(result.latest).toBe("1.0.11");
    expect(await readState(stateFile)).toEqual({ checkedAt: 50, latest: "1.0.11", notified: null });
    const blocker = join(root, "blocker");
    await writeFile(blocker, "file");
    const blocked = await checkLightpandaUpdate({
      stateFile: join(blocker, "state.json"),
      scriptRunner: async () => scriptResult({ stdout: "1.0.12\n" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 60,
    });
    expect(blocked.latest).toBe("1.0.12");
  });

  it("uses the agent directory by default and marks custom renderers unmanaged", async () => {
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    await checkLightpandaUpdate({
      scriptRunner: async () => scriptResult({ stdout: "1.0.11\n" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 42,
    });
    expect(await readState(join(agent, "pi-lightpanda-update.json"))).toEqual({
      checkedAt: 42,
      latest: "1.0.11",
      notified: null,
    });
    const custom = await checkLightpandaUpdate({
      stateFile: join(root, "custom.json"),
      scriptRunner: async () => scriptResult({ stdout: "1.0.11\n" }),
      spawn: spawn.spawnImpl,
      settings: { enabled: true, binaryPath: "/opt/lightpanda", command: null },
      nowMs: 43,
      force: true,
    });
    expect(custom).toMatchObject({ installed: "1.0.4", latest: "1.0.11", managed: false, updateAvailable: true });
  });

  it("does not report an update for equal or newer installed versions", async () => {
    const spawn = makeSpawn(() => ({ stdout: "1.0.11\n", code: 0 }));
    const equal = await checkLightpandaUpdate({
      stateFile: join(root, "equal.json"),
      scriptRunner: async () => scriptResult({ stdout: "1.0.11\n" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 1,
    });
    expect(equal.updateAvailable).toBe(false);
    const newer = await checkLightpandaUpdate({
      stateFile: join(root, "newer.json"),
      scriptRunner: async () => scriptResult({ stdout: "1.0.9\n" }),
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 1,
    });
    expect(newer.updateAvailable).toBe(false);
  });
});

describe("announceLightpandaUpdate", () => {
  function ui() {
    const notify = vi.fn((_message: string, _type?: "info" | "warning" | "error") => {});
    const setStatus = vi.fn((_key: string, _text: string | undefined) => {});
    const value: LightpandaUpdateUi = { notify, setStatus };
    return { notify, setStatus, value };
  }

  it("sets status and notifies once per latest version, then clears when up to date", async () => {
    const stateFile = join(root, "announce.json");
    let installed = "1.0.4";
    let latest = "1.0.11";
    const spawn = makeSpawn((call) => {
      if (call.args.at(-1) === "version") return { stdout: `${installed}\n`, code: 0 };
      return { stdout: "", code: 1 };
    });
    const runner: LightpandaScriptRunner = async (args) => {
      if (args.includes("--latest-version")) return scriptResult({ stdout: `${latest}\n` });
      return scriptResult({ code: 1 });
    };
    const options = {
      stateFile,
      scriptRunner: runner,
      spawn: spawn.spawnImpl,
      settings: MANAGED_SETTINGS,
      nowMs: 1000,
    };
    const first = ui();
    await announceLightpandaUpdate(first.value, options);
    expect(first.setStatus).toHaveBeenCalledWith(
      "lightpanda-update",
      "Lightpanda 1.0.11 available — /lightpanda update",
    );
    expect(first.notify).toHaveBeenCalledTimes(1);
    expect(first.notify.mock.calls[0][0]).toContain("1.0.11");
    expect(first.notify.mock.calls[0][0]).toContain("1.0.4");
    expect(first.notify.mock.calls[0][0]).toContain("/lightpanda update");
    expect(first.notify.mock.calls[0][1]).toBe("info");
    expect((await readState(stateFile)).notified).toBe("1.0.11");
    const second = ui();
    await announceLightpandaUpdate(second.value, options);
    expect(second.setStatus).toHaveBeenCalledWith(
      "lightpanda-update",
      "Lightpanda 1.0.11 available — /lightpanda update",
    );
    expect(second.notify).not.toHaveBeenCalled();
    installed = "1.0.11";
    const third = ui();
    await announceLightpandaUpdate(third.value, options);
    expect(third.setStatus).toHaveBeenCalledWith("lightpanda-update", undefined);
    expect(third.notify).not.toHaveBeenCalled();
    latest = "1.0.12";
    const fourth = ui();
    await announceLightpandaUpdate(fourth.value, { ...options, force: true, nowMs: 2000 });
    expect(fourth.setStatus).toHaveBeenCalledWith(
      "lightpanda-update",
      "Lightpanda 1.0.12 available — /lightpanda update",
    );
    expect(fourth.notify).toHaveBeenCalledTimes(1);
    expect((await readState(stateFile)).notified).toBe("1.0.12");
  });

  it("does nothing for custom renderers", async () => {
    const stateFile = join(root, "custom-announce.json");
    let runnerCalls = 0;
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const current = ui();
    await announceLightpandaUpdate(current.value, {
      stateFile,
      scriptRunner: async () => {
        runnerCalls++;
        return scriptResult({ stdout: "1.0.11\n" });
      },
      spawn: spawn.spawnImpl,
      settings: { enabled: true, binaryPath: "/opt/lightpanda", command: null },
      nowMs: 1000,
    });
    expect(current.notify).not.toHaveBeenCalled();
    expect(current.setStatus).not.toHaveBeenCalled();
    expect(runnerCalls).toBe(0);
  });
});

describe("runLightpandaCommand", () => {
  function managedStubs(initialInstalled = "1.0.4", latest = "1.0.11") {
    let installed = initialInstalled;
    const spawn = makeSpawn((call) => {
      if (call.args.at(-1) === "version") return { stdout: `${installed}\n`, code: 0 };
      return { stdout: "", code: 1 };
    });
    const calls: { args: string[]; timeoutMs: number; signal?: AbortSignal }[] = [];
    const scriptRunner: LightpandaScriptRunner = async (args, options) => {
      calls.push({ args: [...args], timeoutMs: options.timeoutMs, signal: options.signal });
      if (args.includes("--latest-version")) return scriptResult({ stdout: `${latest}\n` });
      return scriptResult({ code: 1, stderr: "unexpected update" });
    };
    return {
      spawn,
      calls,
      scriptRunner,
      setInstalled: (version: string) => {
        installed = version;
      },
    };
  }

  it("status confirms and then updates", async () => {
    const stateFile = join(root, "status-yes.json");
    const stubs = managedStubs();
    const originalRunner = stubs.scriptRunner;
    const scriptRunner: LightpandaScriptRunner = async (args, options) => {
      if (args.includes("--latest-version")) return originalRunner(args, options);
      stubs.setInstalled("1.0.11");
      stubs.calls.push({ args: [...args], timeoutMs: options.timeoutMs, signal: options.signal });
      return scriptResult({ stdout: `${launcher}\n` });
    };
    const { ctx, notify, setStatus, confirm } = commandContext({ confirm: true });
    await runLightpandaCommand("", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile,
      spawn: stubs.spawn.spawnImpl,
      scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).toHaveBeenCalledWith("Lightpanda update", expect.stringContaining("installed 1.0.4"));
    const confirmMessage = confirm.mock.calls[0][1] as string;
    expect(confirmMessage).toContain("latest 1.0.11");
    expect(confirmMessage).toContain("update now?");
    expect(setStatus).toHaveBeenNthCalledWith(1, "lightpanda-update", "Updating Lightpanda to 1.0.11...");
    expect(setStatus).toHaveBeenLastCalledWith("lightpanda-update", undefined);
    expect(notify).toHaveBeenCalledWith("Lightpanda updated to 1.0.11.", "info");
    const updateCall = stubs.calls.find((call) => call.args.includes("--force"));
    expect(updateCall?.args).toEqual([
      "--force",
      "--no-configure",
      "--print-path",
      "--version=1.0.11",
    ]);
  });

  it("status does not update when the confirmation is declined", async () => {
    const stateFile = join(root, "status-no.json");
    const stubs = managedStubs();
    const { ctx, notify, setStatus, confirm } = commandContext({ confirm: false });
    await runLightpandaCommand("status", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile,
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
    expect(stubs.calls).toHaveLength(1);
    expect(stubs.calls[0].args).toEqual(["--latest-version"]);
  });

  it("status reports up to date without prompting", async () => {
    const stubs = managedStubs("1.0.11", "1.0.11");
    const { ctx, notify, confirm } = commandContext();
    await runLightpandaCommand("status", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "status-current.json"),
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("Lightpanda 1.0.11 is up to date.", "info");
  });

  it("status reports custom renderers as manual updates", async () => {
    const stateFile = join(root, "status-custom.json");
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const calls: string[][] = [];
    const scriptRunner: LightpandaScriptRunner = async (args) => {
      calls.push(args);
      return scriptResult({ stdout: "1.0.11\n" });
    };
    const { ctx, notify, confirm } = commandContext();
    await runLightpandaCommand("status", ctx, {
      settings: { enabled: true, binaryPath: "/opt/lightpanda", command: null },
      stateFile,
      spawn: spawn.spawnImpl,
      scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([["--latest-version"]]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("installed 1.0.4");
    expect(notify.mock.calls[0][0]).toContain("latest 1.0.11");
    expect(notify.mock.calls[0][0]).toContain("must be updated manually");
    expect(notify.mock.calls[0][1]).toBe("info");
  });

  it("update never runs the managed updater for a custom command prefix", async () => {
    const stateFile = join(root, "update-custom.json");
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const calls: string[][] = [];
    const scriptRunner: LightpandaScriptRunner = async (args) => {
      calls.push(args);
      return scriptResult({ stdout: "1.0.11\n" });
    };
    const { ctx, notify, confirm } = commandContext();
    await runLightpandaCommand("update", ctx, {
      settings: { enabled: true, binaryPath: null, command: ["wsl.exe", "-e", "lightpanda"] },
      stateFile,
      spawn: spawn.spawnImpl,
      scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([["--latest-version"]]);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("must be updated manually"), "info");
  });

  it("check forces a fresh latest lookup and does not update", async () => {
    const stateFile = join(root, "check.json");
    await writeFile(
      stateFile,
      JSON.stringify({ checkedAt: 1000, latest: "1.0.9", notified: null }),
    );
    const stubs = managedStubs("1.0.4", "1.0.11");
    const { ctx, notify, confirm } = commandContext();
    await runLightpandaCommand("check", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile,
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(stubs.calls).toHaveLength(1);
    expect(stubs.calls[0].args).toEqual(["--latest-version"]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("1.0.11");
    expect(notify.mock.calls[0][0]).toContain("1.0.4");
    expect(notify.mock.calls[0][0]).toContain("/lightpanda update");
    expect(notify.mock.calls[0][1]).toBe("info");
  });

  it("check reports up-to-date and failure results", async () => {
    const upToDate = managedStubs("1.0.11", "1.0.11");
    const first = commandContext();
    await runLightpandaCommand("check", first.ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "check-current.json"),
      spawn: upToDate.spawn.spawnImpl,
      scriptRunner: upToDate.scriptRunner,
      nowMs: 1000,
    });
    expect(first.notify).toHaveBeenCalledWith("Lightpanda 1.0.11 is up to date.", "info");
    const failing = commandContext();
    await runLightpandaCommand("check", failing.ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "check-fail.json"),
      spawn: upToDate.spawn.spawnImpl,
      scriptRunner: async () => scriptResult({ code: 1, stderr: "offline" }),
      nowMs: 1000,
    });
    expect(failing.notify).toHaveBeenCalledWith(
      "Could not fetch the latest stable Lightpanda version.",
      "error",
    );
  });

  it("update runs immediately without confirmation on success", async () => {
    const stateFile = join(root, "update-direct.json");
    const stubs = managedStubs();
    const scriptRunner: LightpandaScriptRunner = async (args, options) => {
      if (args.includes("--latest-version")) return stubs.scriptRunner(args, options);
      stubs.setInstalled("1.0.11");
      stubs.calls.push({ args: [...args], timeoutMs: options.timeoutMs, signal: options.signal });
      return scriptResult({ stdout: `${launcher}\n` });
    };
    const { ctx, notify, setStatus, confirm } = commandContext();
    await runLightpandaCommand("update", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile,
      spawn: stubs.spawn.spawnImpl,
      scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenNthCalledWith(1, "lightpanda-update", "Updating Lightpanda to 1.0.11...");
    expect(setStatus).toHaveBeenLastCalledWith("lightpanda-update", undefined);
    expect(notify).toHaveBeenCalledWith("Lightpanda updated to 1.0.11.", "info");
    expect(stubs.calls.some((call) => call.args.includes("--force"))).toBe(true);
  });

  it("update reports up to date and lookup errors", async () => {
    const stubs = managedStubs("1.0.11", "1.0.11");
    const current = commandContext();
    await runLightpandaCommand("update", current.ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "update-current.json"),
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
      nowMs: 1000,
    });
    expect(current.notify).toHaveBeenCalledWith("Lightpanda 1.0.11 is up to date.", "info");
    expect(stubs.calls.some((call) => call.args.includes("--force"))).toBe(false);
    const failing = commandContext();
    await runLightpandaCommand("update", failing.ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "update-fail-lookup.json"),
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: async () => scriptResult({ code: 1 }),
      nowMs: 1000,
    });
    expect(failing.notify).toHaveBeenCalledWith(
      "Could not fetch the latest stable Lightpanda version.",
      "error",
    );
  });

  it("update reports updater failure and restores the availability status", async () => {
    const stateFile = join(root, "update-fail.json");
    const stubs = managedStubs("1.0.4", "1.0.11");
    const scriptRunner: LightpandaScriptRunner = async (args, options) => {
      if (args.includes("--latest-version")) return stubs.scriptRunner(args, options);
      return scriptResult({ code: 1, stderr: "download failed\nchecksum mismatch\n" });
    };
    const { ctx, notify, setStatus, confirm } = commandContext();
    await runLightpandaCommand("update", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile,
      spawn: stubs.spawn.spawnImpl,
      scriptRunner,
      nowMs: 1000,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(setStatus.mock.calls).toEqual([
      ["lightpanda-update", "Updating Lightpanda to 1.0.11..."],
      ["lightpanda-update", undefined],
      ["lightpanda-update", "Lightpanda 1.0.11 available — /lightpanda update"],
    ]);
    expect(notify).toHaveBeenCalledWith("Lightpanda update failed: checksum mismatch", "error");
  });

  it("unknown arguments report usage", async () => {
    const stubs = managedStubs();
    const { ctx, notify, confirm } = commandContext();
    await runLightpandaCommand("bogus", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "unknown.json"),
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("Usage:");
    expect(notify.mock.calls[0][0]).toContain("/lightpanda");
    expect(notify.mock.calls[0][1]).toBe("error");
    expect(stubs.calls).toHaveLength(0);
  });

  it("requires interactive mode", async () => {
    const stubs = managedStubs();
    const { ctx, notify } = commandContext({ mode: "json" });
    await runLightpandaCommand("", ctx, {
      settings: MANAGED_SETTINGS,
      stateFile: join(root, "non-tui.json"),
      spawn: stubs.spawn.spawnImpl,
      scriptRunner: stubs.scriptRunner,
    });
    expect(notify).toHaveBeenCalledWith("/lightpanda requires interactive mode", "error");
    expect(stubs.calls).toHaveLength(0);
  });

  it("loads settings from ctx.cwd when deps omit them", async () => {
    const cwd = join(root, "project");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ webRender: { lightpandaPath: "/project/lightpanda" } }),
    );
    const spawn = makeSpawn(() => ({ stdout: "1.0.4\n", code: 0 }));
    const { ctx, notify } = commandContext({ cwd });
    await runLightpandaCommand("status", ctx, {
      stateFile: join(root, "project-settings.json"),
      spawn: spawn.spawnImpl,
      scriptRunner: async () => scriptResult({ stdout: "1.0.11\n" }),
      nowMs: 1000,
    });
    expect(spawn.calls[0].binary).toBe("/project/lightpanda");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("must be updated manually"), "info");
  });
});
