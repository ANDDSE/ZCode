/**
 * 受信任进程内 runtime-context provider 模块加载器（平台 v1.1）。
 *
 * 模块来源是运维/开发者显式放置的本地 ESM 文件，运行在 ZCode agent 进程内，
 * 因而拥有完整进程权限，只应从受信任目录加载：
 *   ~/.zcode/context-providers/*.mjs       （可用 ZCODE_CONTEXT_PROVIDERS_DIR 覆盖）
 *
 * 模块契约：
 *   export default {
 *     async activate(ctx) {                     // ctx 是 InProcessPluginContext
 *       ctx.registerProvider({ id: "example", evaluate: ({ requestContext }) => [...] })
 *       // 可继续调用 ctx.effect(() => disposer) 注册清理；卸载时逆序执行
 *     },
 *   }
 *   也支持 default export 直接是 activate 函数；插件 id 固定取自文件名（`trusted:<stem>`）。
 *
 * reload：
 * - HMR watcher（默认开启）：监听目录内直属 `.mjs` 与 `.reload`，150ms 防抖后自动重载；
 *   `ZCODE_DISABLE_PROVIDER_WATCH=1|true` 可关闭，改用显式方式；
 * - 显式：写入/更新 `.reload` 标记，下一次 `read()` 前检查；或调用 `reload()`。
 * 两者都卸载旧模块、重新 import 并激活；模块静态依赖仍按 Node 缓存。
 */
import { mkdirSync, readdirSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  InProcessContextHost,
  InProcessPluginSetup,
} from "@zcode/core";

export const TRUSTED_PROVIDER_RELOAD_MARKER = ".reload";
export const TRUSTED_PROVIDER_STATUS_FILE = ".status.json";

export interface TrustedProviderLoaderOptions {
  host: InProcessContextHost;
  directory: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** 是否自动监听目录变化；默认遵循 ZCODE_DISABLE_PROVIDER_WATCH。 */
  watch?: boolean;
  /** 文件事件合并窗口，默认 150ms。 */
  debounceMs?: number;
  /** 可选的允许文件名/文件名去 .mjs 列表；省略表示目录下全部 .mjs。 */
  allowlist?: string[];
}

export interface TrustedProviderModuleState {
  file: string;
  pluginId: string;
  state: "active" | "failed";
  error?: string;
}

export function resolveTrustedProvidersDirectory(
  env: Record<string, string | undefined> | undefined = process.env,
): string {
  const configured = env?.ZCODE_CONTEXT_PROVIDERS_DIR?.trim();
  return configured || join(homedir(), ".zcode", "context-providers");
}

export function isTrustedProviderWatchEnabled(
  env: Record<string, string | undefined> | undefined = process.env,
): boolean {
  const disabled = env?.ZCODE_DISABLE_PROVIDER_WATCH ?? process.env.ZCODE_DISABLE_PROVIDER_WATCH;
  return !(disabled === "1" || disabled === "true");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 用原生动态 import 加载外部 ESM，避免被 agent bundle 的模块系统改写或打入包内。
 * 查询串用于显式 reload 时绕过 Node 的 ESM 模块缓存；模块的静态依赖仍按 Node 缓存。
 */
const nativeImport = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<unknown>;

async function importExternalModule(specifier: string): Promise<unknown> {
  try {
    return await nativeImport(specifier);
  } catch (error) {
    // Vitest 的 VM 环境没有原生 dynamic import callback；退回词法 import()（仅测试环境需要）。
    // 生产 CJS bundle 里原生 import 可用；模块自身错误仍原样抛出。
    if (error instanceof Error && /dynamic import callback/i.test(error.message)) {
      return await import(specifier);
    }
    throw error;
  }
}

export class TrustedProviderLoader {
  private readonly host: InProcessContextHost;
  private readonly directory: string;
  private readonly log: NonNullable<TrustedProviderLoaderOptions["log"]>;
  private readonly watchEnabled: boolean;
  private readonly debounceMs: number;
  private readonly allowlist: Set<string> | null;
  private readonly modules = new Map<string, TrustedProviderModuleState>();
  private generation = 0;
  private lastMarkerSignature = "";
  private queue: Promise<unknown> = Promise.resolve();
  private watcher?: FSWatcher;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private pendingReload: Promise<void> | null = null;
  private disposed = false;

  constructor(options: TrustedProviderLoaderOptions) {
    this.host = options.host;
    this.directory = options.directory;
    this.log = options.log ?? (() => {});
    this.watchEnabled = options.watch ?? true;
    this.debounceMs = options.debounceMs ?? 150;
    const allow = (options.allowlist ?? []).map((item) => item.trim()).filter(Boolean);
    this.allowlist = allow.length
      ? new Set(allow.map((item) => (item.endsWith(".mjs") ? item : `${item}.mjs`)))
      : null;
  }

  get directoryPath(): string {
    return this.directory;
  }

  /** 初始加载：只加载目录里存在的 .mjs；目录不存在视为没有受信任模块。 */
  async initialize(): Promise<void> {
    this.lastMarkerSignature = this.markerSignature();
    this.ensureDirectory();
    await this.loadAllModules();
    this.writeStatusFile();
    this.startWatching();
  }

  /** read() 前调用：等待 watcher 触发的重载完成；若 `.reload` 标记变化且尚未处理则处理。 */
  async reloadIfRequested(): Promise<boolean> {
    await this.waitForPendingReload();
    const signature = this.markerSignature();
    if (!signature || signature === this.lastMarkerSignature) return false;
    return this.enqueue(async () => {
      const latest = this.markerSignature();
      if (!latest || latest === this.lastMarkerSignature) return false;
      this.lastMarkerSignature = latest;
      await this.performReloadAll();
      return true;
    });
  }

  /** 显式 reload 全部受信任模块；旧模块先卸载，新文件失败时不会留下半套 provider。 */
  async reloadAll(): Promise<void> {
    await this.enqueue(async () => {
      this.lastMarkerSignature = this.markerSignature();
      await this.performReloadAll();
    });
  }

  private async performReloadAll(): Promise<void> {
    this.generation += 1;
    const files = this.listModuleFiles();
    const fileSet = new Set(files);
    for (const [file, state] of [...this.modules.entries()]) {
      if (fileSet.has(file)) continue;
      await this.deactivateModule(state);
      this.modules.delete(file);
    }
    for (const file of files) {
      await this.loadModule(file, true);
    }
    const loaded = [...this.modules.values()].filter((state) => state.state === "active").length;
    this.writeStatusFile();
    this.log("info", `[trusted-context] reloaded ${loaded} module(s) from ${this.directory}`);
  }

  private writeStatusFile(): void {
    try {
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        directory: this.directory,
        watch: this.watchEnabled,
        allowlist: this.allowlist ? [...this.allowlist] : null,
        modules: this.status(),
      };
      writeFileSync(join(this.directory, TRUSTED_PROVIDER_STATUS_FILE), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch (error) {
      this.log("warn", `[trusted-context] cannot write status file: ${errorText(error)}`);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async waitForPendingReload(): Promise<void> {
    const pending = this.pendingReload;
    if (!pending) return;
    try {
      await pending;
    } catch {
      // 重载失败已由 scheduleReload 记录；本次 read 继续使用当前可用实例。
    }
  }

  private startWatching(): void {
    if (!this.watchEnabled || this.disposed) return;
    try {
      this.watcher = watch(this.directory, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : "";
        // 忽略状态文件/临时文件；只在直接 .mjs 或显式 .reload 标记变化时合并重载。
        if (name && !name.endsWith(".mjs") && name !== TRUSTED_PROVIDER_RELOAD_MARKER) return;
        this.scheduleReload(name || "directory");
      });
      this.watcher.on("error", (error) => {
        this.log("warn", `[trusted-context] watcher error: ${errorText(error)}`);
      });
      this.watcher.unref?.();
      this.log("info", `[trusted-context] watching ${this.directory} for module changes (HMR)`);
    } catch (error) {
      this.log("warn", `[trusted-context] cannot watch ${this.directory}: ${errorText(error)}`);
    }
  }

  private scheduleReload(reason: string): void {
    if (!this.watchEnabled || this.disposed) return;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      if (this.disposed) return;
      const task = this.enqueue(async () => {
        this.lastMarkerSignature = this.markerSignature();
        await this.performReloadAll();
        this.log("info", `[trusted-context] HMR reload triggered by ${reason}`);
      }).catch((error) => {
        this.log("warn", `[trusted-context] HMR reload failed: ${errorText(error)}`);
      });
      this.pendingReload = task;
      void task.finally(() => {
        if (this.pendingReload === task) this.pendingReload = null;
      });
    }, this.debounceMs);
    this.reloadTimer.unref?.();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    try {
      this.watcher?.close();
    } catch {
      // ignore watcher close failures during shutdown
    }
    this.watcher = undefined;
    await this.waitForPendingReload();
    await this.enqueue(async () => {});
  }

  status(): TrustedProviderModuleState[] {
    return [...this.modules.values()].map((state) => ({ ...state }));
  }

  private ensureDirectory(): void {
    try {
      mkdirSync(this.directory, { recursive: true });
    } catch (error) {
      this.log("warn", `[trusted-context] cannot create ${this.directory}: ${errorText(error)}`);
    }
  }

  private listModuleFiles(): string[] {
    try {
      return readdirSync(this.directory, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith(".mjs") &&
            !entry.name.startsWith(".") &&
            (!this.allowlist || this.allowlist.has(entry.name)),
        )
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        this.log("warn", `[trusted-context] cannot read ${this.directory}: ${errorText(error)}`);
      }
      return [];
    }
  }

  private markerSignature(): string {
    try {
      const stat = statSync(join(this.directory, TRUSTED_PROVIDER_RELOAD_MARKER));
      if (!stat.isFile()) return "";
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "";
    }
  }

  private async loadAllModules(): Promise<void> {
    for (const file of this.listModuleFiles()) {
      await this.loadModule(file, false);
    }
  }

  private pluginIdFor(file: string): string {
    return `trusted:${file.replace(/\.mjs$/, "")}`;
  }

  private async deactivateModule(state: TrustedProviderModuleState): Promise<void> {
    try {
      await this.host.deactivate(state.pluginId);
    } catch (error) {
      this.log("warn", `[trusted-context] deactivate ${state.pluginId} failed: ${errorText(error)}`);
    }
  }

  private async loadModule(file: string, isReload: boolean): Promise<void> {
    const filePath = join(this.directory, file);
    const pluginId = this.pluginIdFor(file);
    const previous = this.modules.get(file);
    let setup: InProcessPluginSetup;
    try {
      const specifier = `${pathToFileURL(filePath).href}?v=${this.generation}`;
      const loaded = await importExternalModule(specifier);
      const candidate =
        (loaded as { default?: unknown })?.default !== undefined
          ? (loaded as { default?: unknown }).default
          : loaded;
      if (typeof candidate === "function") {
        setup = candidate as InProcessPluginSetup;
      } else if (
        typeof candidate === "object" &&
        candidate !== null &&
        typeof (candidate as { activate?: unknown }).activate === "function"
      ) {
        setup = (candidate as { activate: InProcessPluginSetup }).activate;
      } else {
        throw new Error("module must default-export { activate(ctx) } or an activate function");
      }
    } catch (error) {
      const message = errorText(error);
      this.log("warn", `[trusted-context] load ${file} failed: ${message}`);
      if (previous?.state === "active") {
        // 导入失败时保留旧实例，下一次显式 reload 可修复。
        this.modules.set(file, { ...previous, error: message });
      } else {
        this.modules.set(file, { file, pluginId, state: "failed", error: message });
      }
      return;
    }

    const state = await this.host.activate(pluginId, setup);
    if (state === "active") {
      this.modules.set(file, { file, pluginId, state: "active" });
      this.log("info", `[trusted-context] ${isReload ? "reloaded" : "loaded"} ${file} as ${pluginId}`);
    } else {
      const error = this.host.diagnose().plugins.find((plugin) => plugin.id === pluginId)?.error;
      this.modules.set(file, { file, pluginId, state: "failed", ...(error ? { error } : {}) });
      this.log("warn", `[trusted-context] activate ${file} failed${error ? `: ${error}` : ""}`);
    }
  }
}
