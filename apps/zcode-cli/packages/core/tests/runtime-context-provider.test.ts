import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompactTrigger,
  createRootTraceContext,
  createSessionId,
  type ModelRequest,
  type ModelResult,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { createToolRegistry } from "../src/tool/registry.js";
import {
  buildRuntimeContextAnnouncement,
  lastRuntimeContextSnapshot,
} from "../src/runtime/helpers/runtime-context.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { AgentRuntimeConfig, AgentRuntimeDeps } from "../src/runtime/types.js";
import type { RuntimeContextSection, RuntimeMessageEntry } from "../src/agent/message-history.js";

const FIRST_INTRO = "The following information describes your current session:";
const LATER_INTRO =
  "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const CLEARED =
  "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
const result: ModelResult = {
  finishReason: "stop",
  text: "ok",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

let sessionId: ReturnType<typeof createSessionId>;
let store: ReturnType<typeof createRecordingMessageStore>;
let requests: ModelRequest[];
let respond: ReturnType<typeof vi.fn<(request: ModelRequest) => Promise<ModelResult>>>;

function createRuntime(
  deps: Partial<AgentRuntimeDeps> = {},
  config: Partial<AgentRuntimeConfig> = {},
) {
  const modelFactory = createTestModelFactory({
    generateText: async (request) => {
      requests.push(request);
      return respond(request);
    },
  });
  return createTestAgentRuntime(
    sessionId,
    { mode: "yolo", compact: { enabled: false }, titleGeneration: { enabled: false }, ...config },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: store as never,
      modelFactory,
      ...deps,
    },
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
  respond = vi.fn<(request: ModelRequest) => Promise<ModelResult>>().mockResolvedValue(result);
});

describe("native runtime context provider", () => {
  it("evaluates every model turn, skips equal sections, replaces on change, and clears", async () => {
    let sections: RuntimeContextSection[] = [
      { name: "mood", text: "心情不错" },
      { name: "memory", text: "喜欢猫" },
    ];
    const readRuntimeContext = vi.fn(async () => sections);
    const runtime = createRuntime({ readRuntimeContext });

    await runtime.executeTurn("first");
    expect(readRuntimeContext).toHaveBeenCalledTimes(1);
    expect(readRuntimeContext.mock.calls[0]![0]).toMatchObject({ sessionId });
    expect(contextEntries(runtime).map((entry) => entry.content)).toEqual([
      `${FIRST_INTRO}\n\n心情不错\n\n喜欢猫`,
    ]);
    // 原生上下文只在隐藏附件里，用户原文不被改写。
    expect(JSON.stringify(requests[0]!.messages)).toContain("first");
    expect(JSON.stringify(requests[0]!.messages)).toContain(FIRST_INTRO);

    await runtime.executeTurn("second");
    expect(readRuntimeContext).toHaveBeenCalledTimes(2);
    expect(contextEntries(runtime)).toHaveLength(1);

    sections = [{ name: "mood", text: "有点累" }];
    await runtime.executeTurn("third");
    expect(contextEntries(runtime).map((entry) => entry.content)).toEqual([
      `${FIRST_INTRO}\n\n心情不错\n\n喜欢猫`,
      `${LATER_INTRO}\n\n有点累`,
    ]);
    expect(contextEntries(runtime)[1]!.metadata.runtimeContextSnapshot?.sections).toEqual([
      { name: "mood", text: "有点累" },
    ]);

    sections = [];
    await runtime.executeTurn("fourth");
    expect(contextEntries(runtime).at(-1)?.content).toBe(CLEARED);
    await runtime.executeTurn("fifth");
    expect(contextEntries(runtime)).toHaveLength(3);
    expect(readRuntimeContext).toHaveBeenCalledTimes(5);
  });

  it("re-reads after a tool batch within the same turn", async () => {
    const registry = createToolRegistry();
    registry.register({
      inputSchema: {},
      metadata: {
        name: "Probe",
        concurrentSafe: true,
        destructive: false,
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => "probed",
    });
    const readRuntimeContext = vi
      .fn<NonNullable<AgentRuntimeDeps["readRuntimeContext"]>>()
      .mockResolvedValueOnce([{ name: "mood", text: "before" }])
      .mockResolvedValue([{ name: "mood", text: "after" }]);
    const runtime = createRuntime({ readRuntimeContext, toolRegistry: registry });
    respond.mockResolvedValueOnce({
      ...result,
      text: "",
      finishReason: "tool-calls",
      toolCalls: [{ id: "probe", name: "Probe", input: {} }],
    });

    await runtime.executeTurn("probe");
    expect(requests).toHaveLength(2);
    expect(readRuntimeContext).toHaveBeenCalledTimes(2);
    expect(contextEntries(runtime).map((entry) => entry.content)).toEqual([
      `${FIRST_INTRO}\n\nbefore`,
      `${LATER_INTRO}\n\nafter`,
    ]);
    expect(JSON.stringify(requests[1]!.messages)).toContain("after");
  });

  it("treats null and a rejected read as unavailable, not as a clear", async () => {
    const readRuntimeContext = vi
      .fn<NonNullable<AgentRuntimeDeps["readRuntimeContext"]>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("provider unavailable"))
      .mockResolvedValueOnce([{ name: "mood", text: "回来了" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: "mood", text: "又回来了" }]);
    const runtime = createRuntime({ readRuntimeContext });

    await runtime.executeTurn("one");
    await runtime.executeTurn("two");
    expect(contextEntries(runtime)).toHaveLength(0);
    await runtime.executeTurn("three");
    expect(contextEntries(runtime)[0]?.content).toContain(FIRST_INTRO);
    await runtime.executeTurn("four");
    expect(contextEntries(runtime).at(-1)?.content).toBe(CLEARED);
    await runtime.executeTurn("five");
    expect(contextEntries(runtime).at(-1)?.content).toContain(LATER_INTRO);
    expect(contextEntries(runtime)).toHaveLength(3);
  });

  it("derives retained state from active history, so a dropped snapshot is re-emitted", () => {
    const retained = buildRuntimeContextAnnouncement([], [{ name: "mood", text: "开心" }])!;
    expect(buildRuntimeContextAnnouncement([retained], [{ name: "mood", text: "开心" }])).toBeUndefined();
    const withoutRetained = buildRuntimeContextAnnouncement([], [{ name: "mood", text: "开心" }]);
    expect(withoutRetained?.content).toBe(`${FIRST_INTRO}\n\n开心`);
    expect(lastRuntimeContextSnapshot([retained])?.sections).toEqual([
      { name: "mood", text: "开心" },
    ]);
  });

  it("writes hidden model-only records with native runtime context semantics", async () => {
    const runtime = createRuntime({
      readRuntimeContext: vi.fn(async () => [{ name: "mood", text: "开心" }]),
    });
    await runtime.executeTurn("hello");
    await vi.waitFor(() => expect(store.savedMessages.length).toBeGreaterThan(0));
    const record = store.savedMessages.find(
      (message) =>
        message.semantics?.source === "runtime_context" &&
        message.semantics?.origin === "agent_runtime",
    );
    expect(record).toBeDefined();
    expect(record?.role).toBe("user");
    expect(record?.synthetic).toBe(true);
    expect(record?.visibility).toBe("model-only");
    expect(record?.semantics).toMatchObject({
      origin: "agent_runtime",
      kind: "system_reminder",
      source: "runtime_context",
      uiVisibility: "hidden",
      providerVisibility: "visible",
      transcriptVisibility: "hidden",
    });
    expect(record?.metadata?.runtimeMessage).toMatchObject({
      source: "runtime_context",
      runtimeContextSnapshot: {
        version: 1,
        sections: [{ name: "mood", text: "开心" }],
      },
    });
    // 顶层 source 不写新枚举，避免旧 App 封闭校验拒绝整个会话。
    expect((record as { source?: unknown } | undefined)?.source).not.toBe("runtime_context");
  });

  it("survives compaction and cold resume from persisted structured metadata", async () => {
    const sections: RuntimeContextSection[] = [{ name: "mood", text: "开心" }];
    const readRuntimeContext = vi.fn(async () => sections);
    const runtime = createRuntime(
      { readRuntimeContext },
      { compact: { enabled: true } },
    );
    await runtime.executeTurn("first");
    const compacted = await (runtime as unknown as AgentRuntimeInternal).compactActiveConversation(
      undefined,
      createRootTraceContext({ sessionId }),
      [],
      { trigger: CompactTrigger.Manual },
    );
    expect(compacted.outcome).toBe("compacted");
    await runtime.executeTurn("after compact");
    const afterCompact = contextEntries(runtime);
    expect(afterCompact.length).toBeGreaterThanOrEqual(1);
    expect(lastRuntimeContextSnapshot(afterCompact)?.sections).toEqual(sections);
    expect(afterCompact.at(-1)?.content).toContain("开心");

    const coldStore = createRecordingMessageStore();
    await coldStore.createSession(await store.getSession(sessionId));
    coldStore.savedMessages.push(...structuredClone(store.savedMessages));
    coldStore.savedParts.push(...structuredClone(store.savedParts));
    const cold = createRuntime({ readRuntimeContext, sessionStore: coldStore as never });
    await cold.resumeFromStore();
    const before = contextEntries(cold).length;
    expect(lastRuntimeContextSnapshot(contextEntries(cold))?.sections).toEqual(sections);
    await cold.executeTurn("resumed");
    // 冷恢复后的 provider 内容相同：不重复注入；若历史里快照被切掉则由下一请求补回。
    expect(contextEntries(cold).length).toBeGreaterThanOrEqual(before);
    expect(lastRuntimeContextSnapshot(contextEntries(cold))?.sections).toEqual(sections);
  });
});
