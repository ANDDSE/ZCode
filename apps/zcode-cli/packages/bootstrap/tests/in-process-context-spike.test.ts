import { describe, expect, it } from "vitest";
import {
  createInProcessContextSpikeReader,
  isInProcessContextSpikeEnabled,
} from "../src/zcode-protocol/in-process-context-spike.js";

describe("in-process context spike wiring", () => {
  it("is opt-in only", () => {
    expect(isInProcessContextSpikeEnabled({})).toBe(false);
    expect(isInProcessContextSpikeEnabled({ ZCODE_INPROCESS_CONTEXT_SPIKE: "0" })).toBe(false);
    expect(isInProcessContextSpikeEnabled({ ZCODE_INPROCESS_CONTEXT_SPIKE: "1" })).toBe(true);
  });

  it("returns null when disabled and a working reader when enabled", async () => {
    expect(await createInProcessContextSpikeReader({ workspacePath: "/tmp/ws", env: {} })).toBeNull();
    const reader = await createInProcessContextSpikeReader({
      workspacePath: "/tmp/ws",
      env: { ZCODE_INPROCESS_CONTEXT_SPIKE: "1" },
    });
    expect(reader).not.toBeNull();
    const first = await reader!({ sessionId: "sess_spike" });
    const second = await reader!({ sessionId: "sess_spike" });
    expect(first?.map((section) => section.name)).toEqual([
      "spike_inprocess_workspace",
      "spike_inprocess_time",
    ]);
    expect(first?.[0]?.text).toContain("/tmp/ws");
    expect(second?.[0]).toEqual(first?.[0]);
    expect(second?.map((section) => section.name)).toEqual(first?.map((section) => section.name));

    const withRequestContext = await reader!({
      sessionId: "sess_spike",
      requestContext: {
        turnId: "turn_1",
        step: 2,
        modelSelection: { providerId: "provider", modelId: "model" },
      },
    });
    expect(withRequestContext?.[1]?.text).toContain("turn=turn_1");
    expect(withRequestContext?.[1]?.text).toContain("step=2");
    expect(withRequestContext?.[1]?.text).toContain("model=provider/model");
  });
});
