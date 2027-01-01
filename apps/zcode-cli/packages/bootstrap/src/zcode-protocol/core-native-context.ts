/**
 * ZCode 进程内 runtime-context 平台（v1）：
 * - core-native time_context provider 在 core 进程内求值；
 * - 与现有扩展 RPC provider 的 sections 合并，扩展侧仍是可选 provider；
 * - core 内 required provider 失败按 RequiredContextProviderError fail-closed，其它错误跳过。
 *
 * 默认启用；`ZCODE_DISABLE_INPROCESS_CONTEXT=1` 可完全退回旧的 RPC-only 路径。
 */
import {
  InProcessContextHost,
  RequiredContextProviderError,
  type RuntimeContextRequestContext,
  type RuntimePreStepMessage,
} from "@zcode/core";
import {
  isTrustedProviderWatchEnabled,
  resolveTrustedProvidersDirectory,
  TrustedProviderLoader,
  type TrustedProviderModuleState,
} from "./trusted-provider-loader.js";

type CoreSection = { name: string; text: string };

export interface CoreNativeContextInput {
  sessionId: string;
  signal?: AbortSignal;
  traceContext?: unknown;
  requestContext?: RuntimeContextRequestContext;
}

export type CoreNativeContextReader = (
  input: CoreNativeContextInput,
) => Promise<readonly CoreSection[] | null>;

export interface CoreNativeContextOptions {
  env?: Record<string, string | undefined>;
  warn?: (message: string) => void;
  /** 受信任 provider 模块目录；省略时取 ZCODE_CONTEXT_PROVIDERS_DIR 或 ~/.zcode/context-providers。 */
  providersDir?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** 是否启用受信任模块目录 watcher（HMR）；省略时取 ZCODE_DISABLE_PROVIDER_WATCH。 */
  watch?: boolean;
  /** 可选允许列表（文件名或文件名去 .mjs）；省略时取 ZCODE_CONTEXT_PROVIDERS_ALLOW（逗号分隔），再缺省为全部。 */
  allowlist?: string[];
}

export interface CoreNativeContextHandle {
  read: CoreNativeContextReader;
  /** 显式重载受信任 provider 模块（等价于更新 .reload 标记后的下一次 read）。 */
  reload(): Promise<void>;
  /** 受信任 in-process pre-step hooks：返回仅本次模型请求可见的临时提醒。 */
  preStep(input: CoreNativeContextInput): Promise<readonly RuntimePreStepMessage[] | null>;
  /** 当前受信任模块状态（调试/测试用）。 */
  trustedProviders(): TrustedProviderModuleState[];
  dispose(): Promise<void>;
}

export function isCoreNativeContextEnabled(
  env: Record<string, string | undefined> | undefined = process.env,
): boolean {
  const disabled =
    env?.ZCODE_DISABLE_INPROCESS_CONTEXT ?? process.env.ZCODE_DISABLE_INPROCESS_CONTEXT;
  return !(disabled === "1" || disabled === "true");
}

export function buildCoreTimeContext(
  requestContext?: Pick<RuntimeContextRequestContext, "step">,
  now = new Date(),
): string {
  const hour = now.getHours();
  const period =
    hour < 5
      ? "深夜"
      : hour < 8
        ? "清晨"
        : hour < 11
          ? "上午"
          : hour < 13
            ? "中午"
            : hour < 17
              ? "下午"
              : hour < 19
                ? "傍晚"
                : hour < 23
                  ? "晚上"
                  : "深夜";
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][now.getDay()];
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const step = requestContext?.step;
  return `现在是 ${day}（周${weekday}，${period}）${step ? `；本轮第 ${step} 个模型步骤` : ""}。`;
}

function isRequiredContextError(error: unknown): boolean {
  return (
    error instanceof RequiredContextProviderError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "REQUIRED_CONTEXT_PROVIDER_FAILED")
  );
}

/** 创建 core-native provider host；禁用或激活失败时返回 null（调用方退回 RPC-only）。 */
export async function createCoreNativeContextProvider(
  options: CoreNativeContextOptions = {},
): Promise<CoreNativeContextHandle | null> {
  if (!isCoreNativeContextEnabled(options.env)) return null;
  const host = new InProcessContextHost({
    defaultTimeoutMs: 250,
    log: (level, message) => {
      if (level === "warn" || level === "error") {
        options.warn?.(`[core-native-context] ${message}`);
      } else {
        options.log?.("info", `[core-native-context] ${message}`);
      }
    },
  });
  const state = await host.activate("zcode-core-native", (ctx) => {
    ctx.registerProvider({
      id: "core-time-context",
      order: 100,
      required: false,
      evaluate: ({ requestContext }) => [
        { name: "time_context", text: buildCoreTimeContext(requestContext) },
      ],
    });
  });
  if (state !== "active") {
    options.warn?.(`[core-native-context] host activation state=${state}; falling back to RPC`);
    await host.dispose();
    return null;
  }
  const log =
    options.log ??
    ((level: "info" | "warn" | "error", message: string) => {
      if (level === "info") return;
      options.warn?.(message);
    });
  const providersDir =
    options.providersDir ??
    resolveTrustedProvidersDirectory(options.env);
  const loader = new TrustedProviderLoader({
    host,
    directory: providersDir,
    log,
    watch: options.watch ?? isTrustedProviderWatchEnabled(options.env),
    allowlist:
      options.allowlist ??
      (options.env?.ZCODE_CONTEXT_PROVIDERS_ALLOW ??
        process.env.ZCODE_CONTEXT_PROVIDERS_ALLOW ??
        "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
  });
  await loader.initialize();
  return {
    read: async (input) => {
      try {
        await loader.reloadIfRequested();
      } catch (error) {
        options.warn?.(
          `[core-native-context] trusted provider reload failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return host.read({
        sessionId: input.sessionId,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.requestContext ? { requestContext: input.requestContext } : {}),
      });
    },
    reload: () => loader.reloadAll(),
    trustedProviders: () => loader.status(),
    preStep: (input) =>
      host.runPreStep({
        sessionId: input.sessionId,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.requestContext ? { requestContext: input.requestContext } : {}),
      }),
    dispose: async () => {
      await loader.dispose();
      await host.dispose();
    },
  };
}

/**
 * 合并 RPC sections 与 core-native sections：
 * - core-native section name 优先（旧扩展仍带 time_context 时不会重复）；
 * - RPC sections 在前，core-native 新增 sections 在后；
 * - 任一侧返回数组即视为“有结果”；两侧都 null 才返回 null；
 * - core-native required 失败向上抛；RPC / 普通错误记一次 warn 后跳过。
 */
export function createCompositeRuntimeContextReader(options: {
  coreNative: CoreNativeContextHandle;
  rpc: CoreNativeContextReader;
  warn?: (message: string) => void;
}): CoreNativeContextReader {
  let warnedRpc = false;
  return async (input) => {
    const [coreResult, rpcResult] = await Promise.allSettled([
      options.coreNative.read(input),
      options.rpc(input),
    ]);
    let coreSections: readonly CoreSection[] | null = null;
    if (coreResult.status === "rejected") {
      if (isRequiredContextError(coreResult.reason)) throw coreResult.reason;
      options.warn?.(
        `[core-native-context] core reader failed: ${coreResult.reason instanceof Error ? coreResult.reason.message : String(coreResult.reason)}`,
      );
    } else {
      coreSections = coreResult.value;
    }
    let rpcSections: readonly CoreSection[] | null = null;
    if (rpcResult.status === "rejected") {
      // 扩展 required 失败经 RPC reader 抛出 RequiredContextProviderError 时，不能当作可选 RPC
      // 失败吞掉；继续向上，让 core 在模型请求前 fail-closed。
      if (isRequiredContextError(rpcResult.reason)) throw rpcResult.reason;
      if (!warnedRpc) {
        warnedRpc = true;
        options.warn?.(
          `[core-native-context] RPC/provider reader failed; continuing with core sections: ${rpcResult.reason instanceof Error ? rpcResult.reason.message : String(rpcResult.reason)}`,
        );
      }
    } else {
      rpcSections = rpcResult.value;
    }
    return mergeRuntimeContextSections(rpcSections, coreSections);
  };
}

export function mergeRuntimeContextSections(
  rpcSections: readonly CoreSection[] | null,
  coreSections: readonly CoreSection[] | null,
): readonly CoreSection[] | null {
  const coreArray = Array.isArray(coreSections) ? coreSections : null;
  const rpcArray = Array.isArray(rpcSections) ? rpcSections : null;
  if (!coreArray && !rpcArray) return null;
  const coreNames = new Set((coreArray ?? []).map((section) => section.name));
  const merged: CoreSection[] = [];
  for (const section of rpcArray ?? []) {
    if (!coreNames.has(section.name)) merged.push(section);
  }
  for (const section of coreArray ?? []) merged.push(section);
  return merged;
}
