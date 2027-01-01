/**
 * SPIKE（验证用）：ZCode 进程内 runtime-context provider 宿主的最小模型。
 *
 * 不是生产 API：只用于验证 DSH 式 effect/事务生命周期、错误隔离、卸载/重载与
 * 快照读取端口能否在 CLI core 进程内成立。默认不接入任何生产路径。
 */
import { normalizeRuntimeContextSections } from "./runtime-context.js";
import type { RuntimeContextSection } from "../../agent/message-history.js";
import type { RuntimeContextRequestContext, RuntimePreStepMessage } from "../types.js";

export type InProcessProviderState = "pending" | "activating" | "active" | "failed" | "unloading" | "disposed";
export type InProcessDisposer = () => void | Promise<void>;

export interface InProcessProviderContext {
  sessionId: string;
  signal?: AbortSignal;
  /** 只读请求元信息（turnId / step / modelSelection）；由 runtime 提供。 */
  requestContext?: RuntimeContextRequestContext;
}

export type InProcessProviderResult = readonly RuntimeContextSection[] | null;
export type InProcessProviderEvaluator = (
  context: InProcessProviderContext,
) => InProcessProviderResult | Promise<InProcessProviderResult>;

export interface InProcessProviderRegistration {
  id: string;
  evaluate: InProcessProviderEvaluator;
  /** 数值越小越先；同 order 按注册顺序。 */
  order?: number;
  /** 失败时让本次读取抛出错误，而不是跳过。注意当前 ZCode core 读取端口会把异常也当作跳过。 */
  required?: boolean;
  /** 仅对 Promise 生效；同步阻塞无法被 AbortSignal 抢占。 */
  timeoutMs?: number;
}

export interface InProcessPluginContext {
  /** 注册一个 provider；注册自动成为本插件 effect，随插件卸载撤销。 */
  registerProvider(definition: InProcessProviderRegistration): InProcessDisposer;
  /** 注册一个 pre-step hook：每次模型请求前求值，返回仅本次请求可见的临时提醒。 */
  registerPreStepHook(definition: InProcessPreStepHookRegistration): InProcessDisposer;
  /** 注册一个自定义 effect；回调返回 disposer。 */
  effect(setup: () => InProcessDisposer): InProcessDisposer;
}

export interface InProcessPreStepHookRegistration {
  /** 可选诊断 id；不要求全局唯一。 */
  id?: string;
  /** 数值越小越先；同 order 按注册顺序。 */
  order?: number;
  /** 仅对 Promise 生效；同步阻塞无法被 AbortSignal 抢占。 */
  timeoutMs?: number;
  evaluate: (
    context: InProcessProviderContext,
  ) =>
    | readonly (string | RuntimePreStepMessage)[]
    | null
    | Promise<readonly (string | RuntimePreStepMessage)[] | null>;
}

export type InProcessPluginSetup = (context: InProcessPluginContext) => void | Promise<void>;

export interface InProcessPluginSnapshot {
  id: string;
  state: InProcessProviderState;
  error?: string;
}

export interface InProcessProviderDiagnostic {
  providerId: string;
  pluginId: string;
  ok: boolean;
  durationMs: number;
  skipped?: boolean;
  error?: string;
}

/**
 * required provider 失败的显式错误。core 读取端口只放行这一种错误（fail-closed），
 * 可选 provider 的异常仍按跳过本次处理。导出给 bootstrap reader 与 core 识别。
 */
export class RequiredContextProviderError extends Error {
  readonly code = "REQUIRED_CONTEXT_PROVIDER_FAILED";
  readonly providerId: string;

  constructor(providerId: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RequiredContextProviderError";
    this.providerId = providerId;
  }
}

export interface InProcessContextHostOptions {
  defaultTimeoutMs?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

interface ProviderRecord {
  pluginId: string;
  registration: InProcessProviderRegistration;
  order: number;
  sequence: number;
}

interface PreStepHookRecord {
  pluginId: string;
  key: string;
  registration: InProcessPreStepHookRegistration;
  order: number;
  sequence: number;
}

interface PluginRecord {
  id: string;
  state: InProcessProviderState;
  error?: string;
  effects: InProcessDisposer[];
  setup: InProcessPluginSetup;
}

const DEFAULT_TIMEOUT_MS = 300;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("provider aborted"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * 最小 ContextHost。顺序与 DSH 的对应关系：
 * - 插件有 PENDING/ACTIVATING/ACTIVE/FAILED/UNLOADING/DISPOSED 状态；
 * - 注册与自定义清理都是 effect，卸载按注册逆序执行；
 * - 激活失败会回滚已注册 effect，不留下半套 provider；
 * - 激活/重载串行，旧的先卸载再加载新的；
 * - 单个可选 provider 失败/超时/返回非法只跳过自己，required provider 失败则抛错。
 */
export class InProcessContextHost {
  private readonly plugins = new Map<string, PluginRecord>();
  private readonly providers = new Map<string, ProviderRecord>();
  private readonly preStepHooks = new Map<string, PreStepHookRecord>();
  private readonly defaultTimeoutMs: number;
  private readonly log: NonNullable<InProcessContextHostOptions["log"]>;
  private sequence = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private readonly diagnostics: InProcessProviderDiagnostic[] = [];

  constructor(options: InProcessContextHostOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
  }

  /** 激活插件；同名插件已存在时等价于重载（先安全卸载旧实例再激活新实例）。 */
  async activate(pluginId: string, setup: InProcessPluginSetup): Promise<InProcessProviderState> {
    return this.enqueue(async () => {
      if (this.disposed) throw new Error("context host is disposed");
      const existing = this.plugins.get(pluginId);
      if (existing) await this.unloadRecord(existing);
      const record: PluginRecord = { id: pluginId, state: "activating", effects: [], setup };
      this.plugins.set(pluginId, record);
      try {
        await setup(this.contextFor(record));
        record.state = "active";
        return record.state;
      } catch (error) {
        record.error = errorText(error);
        // 失败时先回滚 effect，再标记 FAILED。保留 record 供诊断，但没有任何 provider 存活。
        record.state = "unloading";
        await this.runEffects(record);
        record.state = "failed";
        this.log("error", `context plugin ${pluginId} activation failed: ${record.error}`);
        return record.state;
      }
    });
  }

  /** 卸载插件并执行它的所有清理；无此插件时是空操作。 */
  async deactivate(pluginId: string): Promise<void> {
    await this.enqueue(async () => {
      const record = this.plugins.get(pluginId);
      if (!record) return;
      await this.unloadRecord(record);
      this.plugins.delete(pluginId);
    });
  }

  /** 永不 reject 的队列任务，保证前一次失败或重载不会卡住后续操作。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async unloadRecord(record: PluginRecord): Promise<void> {
    if (record.state === "unloading" || record.state === "disposed") return;
    const previous = record.state;
    record.state = "unloading";
    await this.runEffects(record);
    record.state = "disposed";
    this.log("info", `context plugin ${record.id} ${previous} -> disposed (${record.effects.length} effects left)`);
  }

  private async runEffects(record: PluginRecord): Promise<void> {
    const effects = record.effects.splice(0).reverse();
    for (const effect of effects) {
      try {
        await effect();
      } catch (error) {
        this.log("error", `context plugin ${record.id} disposer failed: ${errorText(error)}`);
      }
    }
  }

  private contextFor(record: PluginRecord): InProcessPluginContext {
    const addEffect = (disposer: InProcessDisposer): InProcessDisposer => {
      let done = false;
      const wrapped: InProcessDisposer = () => {
        if (done) return;
        done = true;
        return disposer();
      };
      record.effects.push(wrapped);
      return wrapped;
    };
    return {
      registerProvider: (definition) => {
        if (!definition.id || typeof definition.id !== "string") throw new Error("provider id is required");
        if (typeof definition.evaluate !== "function") throw new Error(`provider ${definition.id} has no evaluate()`);
        if (this.providers.has(definition.id)) throw new Error(`duplicate provider id: ${definition.id}`);
        const provider: ProviderRecord = {
          pluginId: record.id,
          registration: definition,
          order: definition.order ?? 0,
          sequence: ++this.sequence,
        };
        this.providers.set(definition.id, provider);
        return addEffect(() => {
          if (this.providers.get(definition.id) === provider) this.providers.delete(definition.id);
        });
      },
      registerPreStepHook: (definition) => {
        if (typeof definition.evaluate !== "function") {
          throw new Error("pre-step hook has no evaluate()");
        }
        const key = `${record.id}:pre-step:${++this.sequence}`;
        const hook: PreStepHookRecord = {
          pluginId: record.id,
          key,
          registration: definition,
          order: definition.order ?? 0,
          sequence: this.sequence,
        };
        this.preStepHooks.set(key, hook);
        return addEffect(() => {
          if (this.preStepHooks.get(key) === hook) this.preStepHooks.delete(key);
        });
      },
      effect: (setup) => {
        const disposer = setup();
        if (typeof disposer !== "function") throw new Error("effect setup must return a disposer");
        return addEffect(disposer);
      },
    };
  }

  /** 按 DSH 式 pre-step 语义读取：每次调用都重新求值，不缓存。 */
  async read(context: InProcessProviderContext): Promise<readonly RuntimeContextSection[] | null> {
    if (this.disposed) return null;
    const active = [...this.providers.values()].filter((provider) => {
      const plugin = this.plugins.get(provider.pluginId);
      return plugin?.state === "active";
    });
    if (active.length === 0) return null;
    active.sort((a, b) => a.order - b.order || a.sequence - b.sequence);

    const results = await Promise.all(active.map(async (provider) => {
      const startedAt = performance.now();
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (context.signal?.aborted) controller.abort();
      else context.signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        const registration = provider.registration;
        const timeoutMs = registration.timeoutMs ?? this.defaultTimeoutMs;
        const value = await withTimeout(
          Promise.resolve().then(() => registration.evaluate({ ...context, signal: controller.signal })),
          timeoutMs,
          controller.signal,
        );
        const durationMs = Math.max(0, performance.now() - startedAt);
        if (value === null) {
          this.diagnostics.push({ providerId: registration.id, pluginId: provider.pluginId, ok: true, durationMs, skipped: true });
          return { provider, ok: true as const, sections: null as readonly RuntimeContextSection[] | null, durationMs };
        }
        if (!Array.isArray(value)) throw new Error("provider must return sections array or null");
        const normalized = normalizeRuntimeContextSections(value);
        this.diagnostics.push({ providerId: registration.id, pluginId: provider.pluginId, ok: true, durationMs });
        return { provider, ok: true as const, sections: normalized as readonly RuntimeContextSection[], durationMs };
      } catch (error) {
        const durationMs = Math.max(0, performance.now() - startedAt);
        const message = errorText(error);
        this.diagnostics.push({ providerId: provider.registration.id, pluginId: provider.pluginId, ok: false, durationMs, error: message });
        this.log("warn", `context provider ${provider.registration.id} failed: ${message}`);
        return { provider, ok: false as const, error: message, durationMs };
      } finally {
        context.signal?.removeEventListener("abort", onExternalAbort);
      }
    }));

    const sections: RuntimeContextSection[] = [];
    const names = new Set<string>();
    let sawArray = false;
    for (const result of results) {
      const registration = result.provider.registration;
      if (!result.ok) {
        if (registration.required) {
          throw new RequiredContextProviderError(
            registration.id,
            `required context provider ${registration.id} failed: ${result.error}`,
          );
        }
        continue;
      }
      if (result.sections === null) continue;
      const duplicate = result.sections.find((section) => names.has(section.name));
      if (duplicate) {
        const message = `context provider ${registration.id} duplicated section ${duplicate.name}`;
        if (registration.required) throw new RequiredContextProviderError(registration.id, message);
        this.log("warn", message);
        continue;
      }
      sawArray = true;
      for (const section of result.sections) {
        names.add(section.name);
        sections.push(section);
      }
    }
    return sawArray ? sections : null;
  }

  /**
   * 运行所有 active 插件的 pre-step hook：每次调用重新求值，不缓存、不写历史。
   * 单个 hook 失败/超时/返回非法只跳过它；没有任何消息时返回 null。
   * 这里是受信任 in-process 能力，不做 required fail-closed（与 runtime-context provider 区分）。
   */
  async runPreStep(context: InProcessProviderContext): Promise<readonly RuntimePreStepMessage[] | null> {
    if (this.disposed) return null;
    const active = [...this.preStepHooks.values()]
      .filter((hook) => {
        const plugin = this.plugins.get(hook.pluginId);
        return plugin?.state === "active";
      })
      .sort((a, b) => a.order - b.order || a.sequence - b.sequence);
    if (active.length === 0) return null;
    const results = await Promise.all(active.map(async (hook) => {
      const startedAt = performance.now();
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (context.signal?.aborted) controller.abort();
      else context.signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        const timeoutMs = hook.registration.timeoutMs ?? this.defaultTimeoutMs;
        const value = await withTimeout(
          Promise.resolve().then(() =>
            hook.registration.evaluate({ ...context, signal: controller.signal }),
          ),
          timeoutMs,
          controller.signal,
        );
        if (value === null) return [];
        if (!Array.isArray(value)) throw new Error("pre-step hook must return messages array or null");
        const messages: RuntimePreStepMessage[] = [];
        for (const item of value) {
          if (typeof item === "string") {
            if (item.trim()) messages.push({ text: item });
          } else if (
            item &&
            typeof item === "object" &&
            typeof (item as { text?: unknown }).text === "string" &&
            (item as { text: string }).text.trim()
          ) {
            messages.push({
              text: (item as { text: string }).text,
              ...(typeof (item as { id?: unknown }).id === "string"
                ? { id: (item as { id: string }).id }
                : {}),
            });
          }
        }
        return messages;
      } catch (error) {
        this.log(
          "warn",
          `context pre-step hook ${hook.registration.id ?? hook.key} failed: ${errorText(error)} (${Math.max(0, Math.round(performance.now() - startedAt))}ms)`,
        );
        return [];
      } finally {
        context.signal?.removeEventListener("abort", onExternalAbort);
      }
    }));
    const messages = results.flat();
    return messages.length > 0 ? messages : null;
  }

  /** 诊断快照：插件状态、provider 名与最近评估记录（最多 100 条）。 */
  diagnose(): {
    plugins: InProcessPluginSnapshot[];
    providers: Array<{ id: string; pluginId: string; order: number; required: boolean }>;
    preStepHooks: Array<{ key: string; pluginId: string; id?: string; order: number }>;
    recentEvaluations: InProcessProviderDiagnostic[];
  } {
    return {
      plugins: [...this.plugins.values()].map((plugin) => ({
        id: plugin.id,
        state: plugin.state,
        ...(plugin.error ? { error: plugin.error } : {}),
      })),
      providers: [...this.providers.values()].map((provider) => ({
        id: provider.registration.id,
        pluginId: provider.pluginId,
        order: provider.order,
        required: provider.registration.required === true,
      })),
      preStepHooks: [...this.preStepHooks.values()].map((hook) => ({
        key: hook.key,
        pluginId: hook.pluginId,
        id: hook.registration.id,
        order: hook.order,
      })),
      recentEvaluations: this.diagnostics.slice(-100),
    };
  }

  /** 停止宿主：串行卸载所有插件 effect。 */
  async dispose(): Promise<void> {
    await this.enqueue(async () => {
      if (this.disposed) return;
      this.disposed = true;
      for (const record of this.plugins.values()) await this.unloadRecord(record);
      this.plugins.clear();
      this.providers.clear();
      this.preStepHooks.clear();
    });
  }
}
