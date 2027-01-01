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
 * 显式 reload：向目录写入/更新 `.reload` 文件；下一次 `read()` 前检查标记，
 * 检测到变化即卸载旧模块、按新文件重新 import 并激活。仅修改 `.mjs` 不会自动生效
 *（HMR 不在本版范围）；标记不存在或未变化时不会 reload。
 */
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  InProcessContextHost,
  InProcessPluginSetup,
} from "@zcode/core";

export const TRUSTED_PROVIDER_RELOAD_MARKER = ".reload";

export interface TrustedProviderLoaderOptions {
  host: InProcessContextHost;
  directory: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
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
  private readonly modules = new Map<string, TrustedProviderModuleState>();
  private generation = 0;
  private lastMarkerSignature = "";

  constructor(options: TrustedProviderLoaderOptions) {
    this.host = options.host;
    this.directory = options.directory;
    this.log = options.log ?? (() => {});
  }

  get directoryPath(): string {
    return this.directory;
  }

  /** 初始加载：只加载目录里存在的 .mjs；目录不存在视为没有受信任模块。 */
  async initialize(): Promise<void> {
    this.lastMarkerSignature = this.markerSignature();
    this.ensureDirectory();
    await this.loadAllModules();
  }

  /** read() 前调用：只有 `.reload` 标记变化时才执行 reload。 */
  async reloadIfRequested(): Promise<boolean> {
    const signature = this.markerSignature();
    if (!signature || signature === this.lastMarkerSignature) return false;
    this.lastMarkerSignature = signature;
    await this.reloadAll();
    return true;
  }

  /** 显式 reload 全部受信任模块；旧模块先卸载，新文件失败时不会留下半套 provider。 */
  async reloadAll(): Promise<void> {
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
    this.log("info", `[trusted-context] reloaded ${loaded} module(s) from ${this.directory}`);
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
        .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs") && !entry.name.startsWith("."))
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
