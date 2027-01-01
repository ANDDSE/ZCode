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
