import { describe, expect, it } from "vitest";
import {
  encodeRequiredContextProviderError,
  isRequiredRuntimeContextProviderError,
  isRequiredRuntimeContextProviderAllowed,
  requiredContextProviderFailureFromError,
  runtimeContextProviderResultSchema,
  RequiredRuntimeContextProviderError,
} from "../src/extension-host/runtimeContext.js";

describe("extension runtime-context required admission", () => {
  it("allows only allowlisted providerId or pluginId:providerId", () => {
    expect(isRequiredRuntimeContextProviderAllowed("acme.plugin", "memory", {})).toBe(false);
    expect(
      isRequiredRuntimeContextProviderAllowed("acme.plugin", "memory", {
        ZCODE_REQUIRED_CONTEXT_PROVIDERS: "memory",
      }),
    ).toBe(true);
    expect(
      isRequiredRuntimeContextProviderAllowed("acme.plugin", "memory", {
        ZCODE_REQUIRED_CONTEXT_PROVIDERS: "other:memory, acme.plugin:memory",
      }),
    ).toBe(true);
    expect(
      isRequiredRuntimeContextProviderAllowed("acme.plugin", "memory", {
        ZCODE_REQUIRED_CONTEXT_PROVIDERS: "other.plugin:memory",
      }),
    ).toBe(false);
  });

  it("parses the explicit failure contract and keeps sections optional on failure", () => {
    const parsed = runtimeContextProviderResultSchema.parse({
      sections: null,
      failure: {
        required: true,
        pluginId: "acme.plugin",
        providerId: "memory",
        message: "required context provider memory failed",
      },
    });
    expect(parsed.failure?.providerId).toBe("memory");
    expect(parsed.sections).toBeNull();
    expect(runtimeContextProviderResultSchema.safeParse({ sections: null }).success).toBe(true);
    expect(
      runtimeContextProviderResultSchema.safeParse({
        sections: null,
        failure: { required: false, pluginId: "a", providerId: "b", message: "x" },
      }).success,
    ).toBe(false);
  });

  it("carries providerId and stable code on the error class", () => {
    const error = new RequiredRuntimeContextProviderError("memory", "boom");
    expect(error.code).toBe("REQUIRED_CONTEXT_PROVIDER_FAILED");
    expect(error.providerId).toBe("memory");
    expect(error.message).toBe("boom");
    expect(isRequiredRuntimeContextProviderError(error)).toBe(true);
    expect(
      isRequiredRuntimeContextProviderError({
        code: "REQUIRED_CONTEXT_PROVIDER_FAILED",
        providerId: "memory",
        message: "cross-bundle copy",
      }),
    ).toBe(true);
    expect(isRequiredRuntimeContextProviderError(new Error("boom"))).toBe(false);
    const wire = new Error(encodeRequiredContextProviderError("memory", "lost props | kept message"));
    expect(requiredContextProviderFailureFromError(wire)).toEqual({
      providerId: "memory",
      message: "lost props | kept message",
    });
    expect(isRequiredRuntimeContextProviderError(wire)).toBe(true);
  });
});
