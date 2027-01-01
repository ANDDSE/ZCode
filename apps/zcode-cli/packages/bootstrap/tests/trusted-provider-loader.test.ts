import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RequiredContextProviderError } from "@zcode/core";
import {
  createCoreNativeContextProvider,
  type CoreNativeContextHandle,
} from "../src/zcode-protocol/core-native-context.js";
import {
  isTrustedProviderWatchEnabled,
  TRUSTED_PROVIDER_RELOAD_MARKER,
  TRUSTED_PROVIDER_STATUS_FILE,
} from "../src/zcode-protocol/trusted-provider-loader.js";

const dirs: string[] = [];
const handles: CoreNativeContextHandle[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-context-providers-"));
  dirs.push(dir);
  return dir;
}

function writeModule(dir: string, file: string, marker: string): void {
  writeFileSync(
    join(dir, file),
    [
      "export default {",
      "  activate(ctx) {",
      `    ctx.registerProvider({ id: "trusted-${marker}", evaluate: ({ requestContext }) => [{ name: "trusted_context", text: ${JSON.stringify(marker)} + ":" + (requestContext?.step ?? "none") }] })`,
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("trusted in-process provider loader", () => {
  it("loads a trusted module next to built-in time context and reloads only on explicit marker or reload()", async () => {
    const dir = tempDir();
    writeModule(dir, "hello.mjs", "v1");
    const logs: string[] = [];
    const handle = await createCoreNativeContextProvider({
      env: {},
      providersDir: dir,
      watch: false,
      log: (_level, message) => logs.push(message),
    });
    expect(handle).not.toBeNull();
    handles.push(handle!);
    const request = {
      sessionId: "sess_test",
      requestContext: {
        turnId: "turn_test",
        step: 2,
        modelSelection: { providerId: "provider", modelId: "model" },
      },
    };
    let sections = await handle!.read(request);
    expect(sections?.map((section) => section.name)).toEqual(["trusted_context", "time_context"]);
    expect(sections?.find((section) => section.name === "trusted_context")?.text).toBe("v1:2");
    expect(handle!.trustedProviders()).toEqual([
      { file: "hello.mjs", pluginId: "trusted:hello", state: "active" },
    ]);

    // 只改文件、不写 .reload：必须继续使用旧模块（显式 reload，不是 HMR）。
    writeModule(dir, "hello.mjs", "v2");
    sections = await handle!.read(request);
    expect(sections?.find((section) => section.name === "trusted_context")?.text).toBe("v1:2");

    writeFileSync(join(dir, TRUSTED_PROVIDER_RELOAD_MARKER), "reload-1", "utf8");
    sections = await handle!.read(request);
    expect(sections?.find((section) => section.name === "trusted_context")?.text).toBe("v2:2");

    // 直接 reload() 也可触发，不依赖 marker。
    writeModule(dir, "hello.mjs", "v3");
    await handle!.reload();
    sections = await handle!.read(request);
    expect(sections?.find((section) => section.name === "trusted_context")?.text).toBe("v3:2");
    expect(logs.some((message) => message.includes("reloaded 1 module(s)"))).toBe(true);
  });

  it("skips an invalid module without breaking built-in time context", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "broken.mjs"), "export default 42;\n", "utf8");
    const warnings: string[] = [];
    const handle = await createCoreNativeContextProvider({
      env: {},
      providersDir: dir,
      watch: false,
      warn: (message) => warnings.push(message),
    });
    handles.push(handle!);
    const sections = await handle!.read({ sessionId: "sess_test" });
    expect(sections?.map((section) => section.name)).toEqual(["time_context"]);
    expect(handle!.trustedProviders()).toEqual([
      {
        file: "broken.mjs",
        pluginId: "trusted:broken",
        state: "failed",
        error: "module must default-export { activate(ctx) } or an activate function",
      },
    ]);
    expect(warnings.some((message) => message.includes("load broken.mjs failed"))).toBe(true);
  });

  it("propagates a failed required trusted provider", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "must.mjs"),
      [
        "export default {",
        "  activate(ctx) {",
        "    ctx.registerProvider({ id: 'must-have', required: true, evaluate: () => { throw new Error('prerequisite missing'); } });",
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );
    const handle = await createCoreNativeContextProvider({ env: {}, providersDir: dir, watch: false });
    handles.push(handle!);
    await expect(handle!.read({ sessionId: "sess_test" })).rejects.toBeInstanceOf(
      RequiredContextProviderError,
    );
  });

  it("works with no trusted directory and only built-in time context", async () => {
    const handle = await createCoreNativeContextProvider({
      env: {},
      providersDir: join(tempDir(), "does-not-exist"),
      watch: false,
    });
    handles.push(handle!);
    expect(handle!.trustedProviders()).toEqual([]);
    const sections = await handle!.read({ sessionId: "sess_test" });
    expect(sections?.map((section) => section.name)).toEqual(["time_context"]);
  });

  it("auto reloads a changed .mjs when the watcher is enabled (HMR), with env kill switch", async () => {
    const dir = tempDir();
    writeModule(dir, "hmr.mjs", "hmr-v1");
    const handle = await createCoreNativeContextProvider({
      env: {},
      providersDir: dir,
      watch: true,
    });
    handles.push(handle!);
    const trustedText = async () =>
      (await handle!.read({ sessionId: "sess_test" }))?.find(
        (section) => section.name === "trusted_context",
      )?.text;
    expect(await trustedText()).toBe("hmr-v1:none");

    writeModule(dir, "hmr.mjs", "hmr-v2");
    let latest: string | undefined;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      latest = await trustedText();
      if (latest === "hmr-v2:none") break;
    }
    expect(latest).toBe("hmr-v2:none");
    expect(isTrustedProviderWatchEnabled({ ZCODE_DISABLE_PROVIDER_WATCH: "1" })).toBe(false);
    expect(isTrustedProviderWatchEnabled({ ZCODE_DISABLE_PROVIDER_WATCH: "true" })).toBe(false);
    expect(isTrustedProviderWatchEnabled({})).toBe(true);
  });

  it("honors an allowlist and writes module diagnostics status for the panel", async () => {
    const dir = tempDir();
    writeModule(dir, "allowed.mjs", "allowed");
    writeModule(dir, "blocked.mjs", "blocked");
    const handle = await createCoreNativeContextProvider({
      env: {},
      providersDir: dir,
      watch: false,
      allowlist: ["allowed"],
    });
    handles.push(handle!);
    const sections = await handle!.read({ sessionId: "sess_test" });
    expect(sections?.map((section) => section.name)).toEqual(["trusted_context", "time_context"]);
    expect(sections?.find((section) => section.name === "trusted_context")?.text).toBe("allowed:none");
    expect(handle!.trustedProviders().map((state) => state.file)).toEqual(["allowed.mjs"]);
    const status = JSON.parse(readFileSync(join(dir, TRUSTED_PROVIDER_STATUS_FILE), "utf8"));
    expect(status.watch).toBe(false);
    expect(status.allowlist).toEqual(["allowed.mjs"]);
    expect(status.modules).toEqual([
      { file: "allowed.mjs", pluginId: "trusted:allowed", state: "active" },
    ]);
  });
});
