import { describe, expect, it, vi } from "vitest";
import {
  InProcessContextHost,
  RequiredContextProviderError,
  type InProcessPluginContext,
} from "../src/runtime/helpers/in-process-context-host.js";

describe("in-process context host spike", () => {
  it("evaluates providers each read in order and aggregates named sections", async () => {
    const host = new InProcessContextHost({ defaultTimeoutMs: 100 });
    const evaluate = vi.fn(() => [{ name: "early", text: "value" }]);
    await host.activate("plugin-a", (ctx) => {
      ctx.registerProvider({ id: "late", order: 20, evaluate: () => [{ name: "late", text: "L" }] });
      ctx.registerProvider({ id: "early", order: 10, evaluate });
    });
    const first = await host.read({ sessionId: "s1" });
    const second = await host.read({ sessionId: "s1" });
    expect(first?.map((section) => section.name)).toEqual(["early", "late"]);
    expect(second).toEqual(first);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "s1" }));
    await host.dispose();
  });

  it("isolates optional provider failures/timeouts but fails closed for a required provider", async () => {
    const host = new InProcessContextHost({ defaultTimeoutMs: 30 });
    await host.activate("mixed", (ctx) => {
      ctx.registerProvider({ id: "throws", evaluate: () => { throw new Error("boom"); } });
      ctx.registerProvider({ id: "hangs", timeoutMs: 10, evaluate: () => new Promise(() => {}) });
      ctx.registerProvider({ id: "good", evaluate: () => [{ name: "good", text: "ok" }] });
    });
    expect(await host.read({ sessionId: "s" })).toEqual([{ name: "good", text: "ok" }]);
    const diagnostics = host.diagnose().recentEvaluations;
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "throws", ok: false, error: "boom" }),
      expect.objectContaining({ providerId: "hangs", ok: false }),
      expect.objectContaining({ providerId: "good", ok: true }),
    ]));

    await host.activate("required", (ctx) => {
      ctx.registerProvider({ id: "must", required: true, evaluate: () => { throw new Error("missing prerequisite"); } });
    });
    await expect(host.read({ sessionId: "s" })).rejects.toBeInstanceOf(RequiredContextProviderError);
    await expect(host.read({ sessionId: "s" })).rejects.toThrow("required context provider must failed");
    await host.dispose();
  });

  it("rolls back effects and providers when activation throws", async () => {
    const host = new InProcessContextHost();
    let disposed = 0;
    const state = await host.activate("bad", (ctx) => {
      ctx.registerProvider({ id: "leaked", evaluate: () => [{ name: "leaked", text: "must disappear" }] });
      ctx.effect(() => () => { disposed += 1; });
      throw new Error("activation failed");
    });
    expect(state).toBe("failed");
    expect(disposed).toBe(1);
    expect(host.diagnose().providers).toEqual([]);
    expect(host.diagnose().plugins[0]).toMatchObject({ id: "bad", state: "failed" });
    expect(await host.read({ sessionId: "s" })).toBeNull();
    await host.dispose();
  });

  it("disposes effects in reverse registration order and removes providers", async () => {
    const host = new InProcessContextHost();
    const events: string[] = [];
    await host.activate("plugin", (ctx) => {
      ctx.effect(() => { events.push("register-a"); return () => { events.push("dispose-a"); }; });
      ctx.registerProvider({ id: "p", evaluate: () => [{ name: "p", text: "v" }] });
      ctx.effect(() => { events.push("register-b"); return () => { events.push("dispose-b"); }; });
    });
    expect(await host.read({ sessionId: "s" })).toEqual([{ name: "p", text: "v" }]);
    await host.deactivate("plugin");
    expect(events).toEqual(["register-a", "register-b", "dispose-b", "dispose-a"]);
    expect(await host.read({ sessionId: "s" })).toBeNull();
    expect(host.diagnose().providers).toEqual([]);
    await host.dispose();
  });

  it("serializes reloads with old effects disposed before new setup and new providers visible", async () => {
    const host = new InProcessContextHost();
    const events: string[] = [];
    const setup = (version: number) => async (ctx: InProcessPluginContext) => {
      events.push(`setup-${version}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      ctx.registerProvider({
        id: "version",
        evaluate: () => { events.push(`eval-${version}`); return [{ name: "v", text: String(version) }]; },
      });
      ctx.effect(() => () => { events.push(`dispose-${version}`); });
    };
    const first = host.activate("p", setup(1));
    const second = host.activate("p", setup(2));
    expect(await first).toBe("active");
    expect(await second).toBe("active");
    expect(events.slice(0, 3)).toEqual(["setup-1", "dispose-1", "setup-2"]);
    expect(await host.read({ sessionId: "s" })).toEqual([{ name: "v", text: "2" }]);
    expect(host.diagnose().plugins).toEqual([{ id: "p", state: "active" }]);
    await host.dispose();
  });

  it("skips duplicate section names across optional providers", async () => {
    const host = new InProcessContextHost();
    await host.activate("dupes", (ctx) => {
      ctx.registerProvider({ id: "first", evaluate: () => [{ name: "same", text: "one" }] });
      ctx.registerProvider({ id: "second", evaluate: () => [{ name: "same", text: "two" }] });
    });
    expect(await host.read({ sessionId: "s" })).toEqual([{ name: "same", text: "one" }]);
    await host.dispose();
  });

  it("runs pre-step hooks with request metadata and removes them on deactivate", async () => {
    const host = new InProcessContextHost();
    const seen: string[] = [];
    await host.activate("pre-step-plugin", (ctx) => {
      ctx.registerPreStepHook({
        id: "ephemeral",
        evaluate: ({ requestContext }) => {
          seen.push(`step=${requestContext?.step}`);
          return [{ id: "test", text: `pre-step step=${requestContext?.step}` }, "plain"];
        },
      });
    });
    const requestContext = {
      turnId: "turn_test",
      step: 2,
      modelSelection: { providerId: "provider", modelId: "model" },
    };
    expect(await host.runPreStep({ sessionId: "s", requestContext })).toEqual([
      { id: "test", text: "pre-step step=2" },
      { text: "plain" },
    ]);
    expect(seen).toEqual(["step=2"]);
    expect(host.diagnose().preStepHooks).toHaveLength(1);
    await host.deactivate("pre-step-plugin");
    expect(await host.runPreStep({ sessionId: "s", requestContext })).toBeNull();
    expect(host.diagnose().preStepHooks).toEqual([]);
    await host.dispose();
  });
});
