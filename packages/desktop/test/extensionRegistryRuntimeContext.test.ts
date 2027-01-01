import { afterEach, describe, expect, it } from "vitest";
import { ExtensionRegistry } from "../src/extension-host/registry.js";

const originalEnv = process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS;

afterEach(() => {
  if (originalEnv === undefined) delete process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS;
  else process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS = originalEnv;
});

function registryWithProvider(options: {
  required: boolean;
  evaluate: () => unknown;
  allowlist?: string;
}): ExtensionRegistry {
  if (options.allowlist === undefined) delete process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS;
  else process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS = options.allowlist;
  const registry = new ExtensionRegistry(1, {} as never, {} as never, () => {});
  const decl = {
    pluginId: "acme.plugin",
    version: "0.1.0",
    rootPath: "C:/fake/acme.plugin",
    activationEvents: [],
    commands: [],
    views: [],
    runtimeContextProviders: ["memory"],
    ...(options.required ? { requiredRuntimeContextProviders: ["memory"] } : {}),
    slotItems: [],
  };
  const record = {
    decl,
    declKey: JSON.stringify(decl),
    activationEvents: new Set<string>(),
    state: "active",
    activation: null,
    context: null,
    module: null,
    commands: new Map(),
    views: new Map(),
    runtimeContextProviders: new Map([
      ["memory", options.evaluate as never],
    ]),
    itemIds: new Set<string>(),
  };
  (registry as unknown as { records: Map<string, unknown> }).records.set("acme.plugin", record);
  return registry;
}

describe("ExtensionRegistry runtime-context required", () => {
  it("returns a failure object for an allowlisted required provider that throws", async () => {
    const registry = registryWithProvider({
      required: true,
      allowlist: "acme.plugin:memory",
      evaluate: () => {
        throw new Error("memory unavailable");
      },
    });
    const result = await registry.readRuntimeContext({ sessionId: "sess_test" });
    expect(result.sections).toBeNull();
    expect(result.failure).toEqual({
      required: true,
      pluginId: "acme.plugin",
      providerId: "memory",
      message: "required runtime context provider memory failed: memory unavailable",
    });
  });

  it("treats a non-allowlisted required declaration as optional", async () => {
    const registry = registryWithProvider({
      required: true,
      evaluate: () => {
        throw new Error("memory unavailable");
      },
    });
    const result = await registry.readRuntimeContext({ sessionId: "sess_test" });
    expect(result).toEqual({ sections: null });
  });

  it("returns sections when an allowlisted required provider succeeds", async () => {
    const registry = registryWithProvider({
      required: true,
      allowlist: "memory",
      evaluate: () => ({ sections: [{ name: "memory", text: "hello" }] }),
    });
    const result = await registry.readRuntimeContext({ sessionId: "sess_test" });
    expect(result).toEqual({ sections: [{ name: "memory", text: "hello" }] });
  });
});
