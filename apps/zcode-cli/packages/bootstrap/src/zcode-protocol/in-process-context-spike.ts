/**
 * Phase 1 验证：把 core 内只读 provider 真正接进 createWorkspaceZCodeApp。
 *
 * 仅在 ZCODE_INPROCESS_CONTEXT_SPIKE=1 时启用；默认仍走原来的 Host/扩展 RPC 读取。
 * 这两个 provider 是验证用假数据，不代表正式上下文来源；没有扩展 port 能力。
 */
import { InProcessContextHost, type RuntimeContextRequestContext } from "@zcode/core";

type SpikeSection = { name: string; text: string };
type SpikeReader = (input: {
  sessionId: string;
  signal?: AbortSignal;
  traceContext?: unknown;
  requestContext?: RuntimeContextRequestContext;
}) => Promise<readonly SpikeSection[] | null>;

export interface InProcessContextSpikeOptions {
  workspacePath: string;
  env?: Record<string, string | undefined>;
  warn?: (message: string) => void;
}

export function isInProcessContextSpikeEnabled(
  env: Record<string, string | undefined> | undefined = process.env,
): boolean {
  const value = env?.ZCODE_INPROCESS_CONTEXT_SPIKE ?? process.env.ZCODE_INPROCESS_CONTEXT_SPIKE;
  return value === "1" || value === "true";
}

function localDateTimePeriod(now = new Date()): string {
  const hour = now.getHours();
  const period = hour < 5 ? "深夜" : hour < 8 ? "清晨" : hour < 11 ? "上午" : hour < 13 ? "中午" : hour < 17 ? "下午" : hour < 19 ? "傍晚" : hour < 23 ? "晚上" : "深夜";
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][now.getDay()];
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return `${day}（周${weekday}，${period}）`;
}

/** 创建 core 内只读 provider reader；未启用或激活失败时返回 null，让调用方回退旧 RPC。 */
export async function createInProcessContextSpikeReader(
  options: InProcessContextSpikeOptions,
): Promise<SpikeReader | null> {
  if (!isInProcessContextSpikeEnabled(options.env)) return null;
  const host = new InProcessContextHost({
    defaultTimeoutMs: 250,
    log: (level, message) => {
      if (level === "warn" || level === "error") options.warn?.(`[context-spike] ${message}`);
    },
  });
  const state = await host.activate("zcode-core-native-spike", (ctx) => {
    ctx.registerProvider({
      id: "spike-workspace",
      order: 100,
      evaluate: () => [
        { name: "spike_inprocess_workspace", text: `进程内 provider 测试：工作区 ${options.workspacePath}` },
      ],
    });
    ctx.registerProvider({
      id: "spike-clock",
      order: 110,
      evaluate: ({ requestContext }) => [{
        name: "spike_inprocess_time",
        text: `进程内 provider 测试：当前 ${localDateTimePeriod()}；turn=${requestContext?.turnId ?? "?"}；step=${requestContext?.step ?? "?"}；model=${requestContext ? `${requestContext.modelSelection.providerId}/${requestContext.modelSelection.modelId}` : "?"}`,
      }],
    });
    ctx.effect(() => () => {
      // 仅用于验证 effect 生命周期；host 在本 PoC 中跟随 app 进程生命周期。
    });
  });
  if (state !== "active") {
    options.warn?.(`[context-spike] host activation state=${state}; falling back to RPC`);
    await host.dispose();
    return null;
  }
  return (input) =>
    host.read({
      sessionId: input.sessionId,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.requestContext ? { requestContext: input.requestContext } : {}),
    });
}
