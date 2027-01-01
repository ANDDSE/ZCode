import { z } from "zod";

/**
 * 扩展进程的运行时上下文 provider 协议（Host→扩展）。
 * 多个已声明 provider 由扩展进程按声明顺序求值、汇总 sections；Host 只做最终校验和路由。
 */
export const runtimeContextRequestContextSchema = z
  .object({
    turnId: z.string().min(1),
    step: z.number().int().positive(),
    modelSelection: z
      .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
      .strict(),
  })
  .strict();
export type RuntimeContextRequestContext = z.infer<typeof runtimeContextRequestContextSchema>;

export const runtimeContextProviderContextSchema = z
  .object({
    sessionId: z.string().min(1),
    requestContext: runtimeContextRequestContextSchema.optional(),
  })
  .strict();
export type RuntimeContextProviderContext = z.infer<typeof runtimeContextProviderContextSchema>;

export const runtimeContextProviderSectionSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    text: z.string().trim().min(1).max(32_000),
  })
  .strict();
export type RuntimeContextProviderSection = z.infer<typeof runtimeContextProviderSectionSchema>;

export const runtimeContextProviderFailureSchema = z
  .strictObject({
    required: z.literal(true),
    pluginId: z.string().min(1),
    providerId: z.string().min(1),
    message: z.string().min(1),
  });
export type RuntimeContextProviderFailure = z.infer<typeof runtimeContextProviderFailureSchema>;

export const runtimeContextProviderResultSchema = z
  .object({
    sections: z.array(runtimeContextProviderSectionSchema).nullable(),
    /** 仅由 Host registry 在 required provider 失败时填写；provider 自己不需要返回。 */
    failure: runtimeContextProviderFailureSchema.optional(),
  })
  .strict();
export type RuntimeContextProviderResult = z.infer<typeof runtimeContextProviderResultSchema>;

/** 插件注册的 provider 函数；返回 null 表示本次跳过（不清空），空数组表示明确无上下文。 */
export type RuntimeContextProvider = (
  context: RuntimeContextProviderContext,
) => RuntimeContextProviderResult | Promise<RuntimeContextProviderResult>;

/**
 * 受信任/受控的 extension required provider 失败时，跨 Host/service 层传播的显式错误。
 * 只有清单声明 required 且被 ZCODE_REQUIRED_CONTEXT_PROVIDERS 允许的 provider 才能触发。
 */
export class RequiredRuntimeContextProviderError extends Error {
  readonly code = "REQUIRED_CONTEXT_PROVIDER_FAILED";
  readonly providerId: string;

  constructor(providerId: string, message: string) {
    super(message);
    this.name = "RequiredRuntimeContextProviderError";
    this.providerId = providerId;
  }
}

/** 跨 RPC 边界可能只保留 Error.message；用该前缀把 providerId 与原因带过去。 */
export const REQUIRED_CONTEXT_PROVIDER_ERROR_PREFIX = "REQUIRED_CONTEXT_PROVIDER_FAILED|";

export function encodeRequiredContextProviderError(providerId: string, message: string): string {
  return `${REQUIRED_CONTEXT_PROVIDER_ERROR_PREFIX}${providerId}|${message}`;
}

/** 从任意跨层错误中还原 required 失败的 providerId 与 message；非 required 失败返回 null。 */
export function requiredContextProviderFailureFromError(
  error: unknown,
): { providerId: string; message: string } | null {
  if (error instanceof RequiredRuntimeContextProviderError) {
    return { providerId: error.providerId, message: error.message };
  }
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    const providerId = (error as { providerId?: unknown }).providerId;
    const message = (error as { message?: unknown }).message;
    if (code === "REQUIRED_CONTEXT_PROVIDER_FAILED" && typeof providerId === "string") {
      return { providerId, message: typeof message === "string" ? message : "required context provider failed" };
    }
    if (
      typeof message === "string" &&
      message.startsWith(REQUIRED_CONTEXT_PROVIDER_ERROR_PREFIX)
    ) {
      const rest = message.slice(REQUIRED_CONTEXT_PROVIDER_ERROR_PREFIX.length);
      const separator = rest.indexOf("|");
      if (separator > 0) {
        return { providerId: rest.slice(0, separator), message: rest.slice(separator + 1) };
      }
    }
  }
  return null;
}

/** 跨 bundle/进程边界时 instanceof 可能失效，按稳定 code+providerId 识别同一个错误。 */
export function isRequiredRuntimeContextProviderError(
  error: unknown,
): error is RequiredRuntimeContextProviderError {
  return requiredContextProviderFailureFromError(error) !== null;
}

/**
 * required extension provider 准入列表：逗号分隔的 `providerId` 或 `pluginId:providerId`。
 * 未配置时没有任何 extension provider 可以声明 required（默认仍全部 optional）。
 */
export function isRequiredRuntimeContextProviderAllowed(
  pluginId: string,
  providerId: string,
  env: Record<string, string | undefined> | undefined = process.env,
): boolean {
  const raw = env?.ZCODE_REQUIRED_CONTEXT_PROVIDERS ?? process.env.ZCODE_REQUIRED_CONTEXT_PROVIDERS;
  if (!raw) return false;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .some((item) => item === providerId || item === `${pluginId}:${providerId}`);
}
