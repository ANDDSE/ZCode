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

export const runtimeContextProviderResultSchema = z
  .object({ sections: z.array(runtimeContextProviderSectionSchema).nullable() })
  .strict();
export type RuntimeContextProviderResult = z.infer<typeof runtimeContextProviderResultSchema>;

/** 插件注册的 provider 函数；返回 null 表示本次跳过（不清空），空数组表示明确无上下文。 */
export type RuntimeContextProvider = (
  context: RuntimeContextProviderContext,
) => RuntimeContextProviderResult | Promise<RuntimeContextProviderResult>;
