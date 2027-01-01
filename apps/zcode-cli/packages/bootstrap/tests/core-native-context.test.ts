import { describe, expect, it, vi } from "vitest";
import { RequiredContextProviderError } from "@zcode/core";
import {
  buildCoreTimeContext,
  createCompositeRuntimeContextReader,
  createCoreNativeContextProvider,
  isCoreNativeContextEnabled,
  mergeRuntimeContextSections,
} from "../src/zcode-protocol/core-native-context.js";

describe("core-native runtime context platform v1", () => {
  it("is enabled by default and can be disabled by env", () => {
    expect(isCoreNativeContextEnabled({})).toBe(true);
    expect(isCoreNativeContextEnabled({ ZCODE_DISABLE_INPROCESS_CONTEXT: "1" })).toBe(false);
    expect(isCoreNativeContextEnabled({ ZCODE_DISABLE_INPROCESS_CONTEXT: "true" })).toBe(false);
  });

  it("builds coarse time context with the current model step", () => {
    const text = buildCoreTimeContext({ step: 2 }, new Date(2027, 0, 1, 15, 0, 0));
    expect(text).toBe("现在是 2027-01-01（周五，下午）；本轮第 2 个模型步骤。");
    expect(buildCoreTimeContext(undefined, new Date(2027, 0, 1, 15, 0, 0))).toBe(
      "现在是 2027-01-01（周五，下午）。",
    );
  });

  it("creates the in-process time provider and reads requestContext.step", async () => {
    expect(await createCoreNativeContextProvider({ env: { ZCODE_DISABLE_INPROCESS_CONTEXT: "1" } })).toBeNull();
    const handle = await createCoreNativeContextProvider({ env: {}, watch: false });
    expect(handle).not.toBeNull();
    const sections = await handle!.read({
      sessionId: "sess_test",
      requestContext: {
        turnId: "turn_test",
        step: 2,
        modelSelection: { providerId: "provider", modelId: "model" },
      },
    });
    expect(sections?.map((section) => section.name)).toEqual(["time_context"]);
    expect(sections?.[0]?.text).toContain("本轮第 2 个模型步骤");
    await handle!.dispose();
  });

  it("merges RPC and core-native sections, preferring core-native duplicate names", () => {
    expect(
      mergeRuntimeContextSections(
        [
          { name: "chat_scope", text: "chat" },
          { name: "time_context", text: "old bridge time" },
          { name: "memory", text: "memory" },
        ],
        [{ name: "time_context", text: "core time" }],
      ),
    ).toEqual([
      { name: "chat_scope", text: "chat" },
      { name: "memory", text: "memory" },
      { name: "time_context", text: "core time" },
    ]);
    expect(mergeRuntimeContextSections(null, null)).toBeNull();
    expect(mergeRuntimeContextSections(null, [])).toEqual([]);
    expect(mergeRuntimeContextSections([], null)).toEqual([]);
  });

  it("keeps core sections when RPC fails, and propagates required core failures", async () => {
    const coreHandle = {
      read: vi.fn(async () => [{ name: "time_context", text: "core time" }]),
      dispose: async () => {},
    };
    const warn = vi.fn();
    const reader = createCompositeRuntimeContextReader({
      coreNative: coreHandle,
      rpc: async () => {
        throw new Error("host unavailable");
      },
      warn,
    });
    expect(await reader({ sessionId: "s" })).toEqual([{ name: "time_context", text: "core time" }]);
    expect(warn).toHaveBeenCalledTimes(1);

    const failingCore = {
      read: async () => {
        throw new RequiredContextProviderError("must-have", "required context provider must-have failed");
      },
      dispose: async () => {},
    };
    const requiredReader = createCompositeRuntimeContextReader({
      coreNative: failingCore,
      rpc: async () => [{ name: "chat_scope", text: "chat" }],
    });
    await expect(requiredReader({ sessionId: "s" })).rejects.toBeInstanceOf(RequiredContextProviderError);

    // required failure 也可能来自扩展 RPC reader（不是 core-native）；同样必须 fail-closed。
    const rpcRequiredReader = createCompositeRuntimeContextReader({
      coreNative: { read: async () => [{ name: "time_context", text: "core time" }], dispose: async () => {} },
      rpc: async () => {
        throw new RequiredContextProviderError("ext-required", "required extension provider failed");
      },
    });
    await expect(rpcRequiredReader({ sessionId: "s" })).rejects.toBeInstanceOf(RequiredContextProviderError);
  });
});
