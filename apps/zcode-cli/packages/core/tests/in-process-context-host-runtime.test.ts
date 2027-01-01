import { beforeEach, describe, expect, it } from "vitest";
import {
  createSessionId,
  type ModelRequest,
  type ModelResult,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { InProcessContextHost } from "../src/runtime/helpers/in-process-context-host.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { AgentRuntimeDeps } from "../src/runtime/types.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";

const result: ModelResult = {
  finishReason: "stop",
  text: "ok",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

let sessionId: ReturnType<typeof createSessionId>;
let store: ReturnType<typeof createRecordingMessageStore>;
let requests: ModelRequest[];

function createRuntime(deps: Partial<AgentRuntimeDeps> = {}) {
  const modelFactory = createTestModelFactory({
    generateText: async (request) => {
      requests.push(request);
      return result;
    },
  });
  return createTestAgentRuntime(
    sessionId,
    { mode: "yolo", compact: { enabled: false }, titleGeneration: { enabled: false } },
    { eventStore: createTestSessionEventStore(), sessionStore: store as never, modelFactory, ...deps },
  );
}

const entries = (runtime: ReturnType<typeof createTestAgentRuntime>) =>
  (runtime as unknown as AgentRuntimeInternal).messageHistory.toRuntimeEntries();
const contextEntries = (runtime: ReturnType<typeof createTestAgentRuntime>) =>
  entries(runtime).filter(
    (entry): entry is Extract<RuntimeMessageEntry, { kind: "attachment" }> =>
      entry.kind === "attachment" && entry.metadata.source === "runtime_context",
  );

beforeEach(() => {
  sessionId = createSessionId();
  store = createRecordingMessageStore();
  requests = [];
});

describe("in-process context host + core projection", () => {
  it("feeds host sections through the real readRuntimeContext port and dedupes per step", async () => {
    const host = new InProcessContextHost();
    let live = "上午";
    await host.activate("core-native", (ctx) => {
      ctx.registerProvider({
        id: "chat",
        order: 0,
        evaluate: () => [{ name: "chat_scope", text: "当前聊天：private:test" }],
      });
      ctx.registerProvider({
        id: "clock",
        order: 10,
        evaluate: () => [{ name: "time_context", text: `现在是${live}` }],
      });
    });
    const seenRequestContexts: Array<Record<string, unknown> | undefined> = [];
    const runtime = createRuntime({
      readRuntimeContext: async ({ sessionId: sid, requestContext }) => {
        seenRequestContexts.push(requestContext as Record<string, unknown> | undefined);
        return host.read({ sessionId: sid, ...(requestContext ? { requestContext } : {}) });
      },
    });
    await runtime.executeTurn("first");
    await runtime.executeTurn("second");
    expect(seenRequestContexts[0]).toMatchObject({
      step: 1,
      modelSelection: { providerId: expect.any(String), modelId: expect.any(String) },
    });
    expect(typeof seenRequestContexts[0]?.turnId).toBe("string");
    expect(contextEntries(runtime)).toHaveLength(1);
    expect(contextEntries(runtime)[0]?.metadata.runtimeContextSnapshot?.sections).toEqual([
      { name: "chat_scope", text: "当前聊天：private:test" },
      { name: "time_context", text: "现在是上午" },
    ]);
    expect(contextEntries(runtime)[0]?.content).toContain("当前聊天");
    expect(contextEntries(runtime)[0]?.content).toContain("现在是上午");

    live = "下午";
    await runtime.executeTurn("third");
    expect(contextEntries(runtime)).toHaveLength(2);
    expect(contextEntries(runtime)[1]?.metadata.runtimeContextSnapshot?.sections).toEqual([
      { name: "chat_scope", text: "当前聊天：private:test" },
      { name: "time_context", text: "现在是下午" },
    ]);
    expect(requests.every((request) => request.messages.some((message) => message.role === "user"))).toBe(true);
    await host.dispose();
  });

  it("still swallows plain/optional provider failures even with request metadata", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const runtime = createRuntime({
      readRuntimeContext: async (input) => {
        seen.push({ ...input });
        throw new Error("optional provider failed");
      },
    });
    await runtime.executeTurn("still runs");
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual([
      "requestContext",
      "sessionId",
      "signal",
      "traceContext",
    ]);
    expect(seen[0]?.requestContext).toMatchObject({
      step: 1,
      modelSelection: { providerId: expect.any(String), modelId: expect.any(String) },
    });
    expect(contextEntries(runtime)).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });

  it("fails closed before the model request when an in-process required provider fails", async () => {
    const host = new InProcessContextHost();
    await host.activate("required-native", (ctx) => {
      ctx.registerProvider({
        id: "must-have",
        required: true,
        evaluate: () => {
          throw new Error("prerequisite missing");
        },
      });
    });
    const runtime = createRuntime({
      readRuntimeContext: ({ sessionId: sid, requestContext }) =>
        host.read({ sessionId: sid, ...(requestContext ? { requestContext } : {}) }),
    });
    await expect(runtime.executeTurn("blocked")).rejects.toThrow();
    expect(requests).toHaveLength(0);
    expect(contextEntries(runtime)).toHaveLength(0);
    await host.dispose();
  });

  it("injects pre-step reminders only into the current request without persisting history", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const runtime = createRuntime({
      readPreStepMessages: async (input) => {
        seen.push({
          ...input,
          requestContext: input.requestContext as Record<string, unknown> | undefined,
        });
        return [{ id: "self-test", text: `临时 pre-step 提醒：step=${input.requestContext?.step ?? "?"}` }];
      },
    });
    await runtime.executeTurn("first");
    await runtime.executeTurn("second");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.requestContext).toMatchObject({ step: 1 });
    expect(seen[1]?.requestContext).toMatchObject({ step: 1 });
    expect(JSON.stringify(requests[0]?.messages)).toContain("临时 pre-step 提醒：step=1");
    expect(JSON.stringify(requests[1]?.messages)).toContain("临时 pre-step 提醒：step=1");
    // ephemeral: 不进 messageHistory
    expect(
      entries(runtime).some(
        (entry) =>
          entry.kind === "attachment" &&
          (entry.metadata as { source?: string }).source === "pre_step",
      ),
    ).toBe(false);
  });
});
