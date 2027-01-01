# ZCode CLI 原生运行时上下文（Runtime Context）设计 v2

## 文档定位

本文定义 ZCode CLI 中与 DSH `runtime-context` 等价的动态运行时上下文能力：provider 在每个模型请求前求值，核心按结构化 sections 比较，只在首次、变化、清空或保留历史中丢失快照时写入一条隐藏提醒。

实现参考 DSH `dsh-agent-loop/src/runtime-context.ts` 与 `dsh-system-prompt` 的 context provider 语义，但资源所有者、协议和持久化使用 ZCode 自己的边界。

## 目标

1. 运行时上下文不是用户输入、不是系统提示词片段，而是一条独立、模型可见、界面隐藏的 user-role `<system-reminder>` 快照。
2. 每个模型请求（含工具批次后的下一步、恢复重试、续写、压缩后首个请求、new-turn 通知首请求）在发请求前重新读取 provider 的当前 sections。
3. 核心比较有序的 `{ name, text }` sections；相同不写，变化写完整新快照，清空写 cleared，从未有过且为空不写。
4. 快照的“已保留状态”只从当前活动运行时历史推导；不维护额外的内存去重状态。提交成功才更新历史。
5. 压缩（手动、自动、reactive）移除旧快照后自动重注完整快照；旧快照仍保留且内容相同则不重复。
6. 冷恢复、fork、rewind、retry 后行为与热态一致。
7. provider 读取失败、超时、Host/扩展不可用只跳过本次同步，不写 cleared，不阻塞模型请求。

## 非目标

- 不把运行时上下文塞进用户 prompt 或真实用户消息。
- 不新增扩展 API 的 per-input `runtimeContext` 字段。DSH 的 provider 是会话级按步求值，不是某条用户消息的附属文本；用 provider 端口更接近其语义，也避免把上下文写进 V4 QueueItem。
- 不允许 provider 改写用户原文、工具结果或系统提示词。
- 不支持远程 workspace / Web / standalone CLI 的 provider：没有扩展宿主时 Host 返回 `null`，核心跳过，不报错。

## 数据模型

```ts
interface RuntimeContextSection {
  name: string; // 稳定、唯一、非空；例如 mood / memory / memory_vault / chat_scope
  text: string; // 非空正文
}

interface RuntimeContextSnapshotMetadata {
  version: 1;
  sections: RuntimeContextSection[];
}
```

- provider 每次返回**当前完整列表**，不是增量。
- 顺序有意义：按 provider 返回顺序比较和渲染。
- `[]` 是明确的“当前无上下文”，不等同于读取失败。
- 核心忽略空 text 的 section；若规范化后为空数组，按空上下文处理。
- 每个 provider 只返回一份快照；多个模块的 section 由 provider 汇总。

## Provider 端口

core 定义 Host 端口（结构在 `AgentRuntimeDeps`）：

```ts
readRuntimeContext?: (input: {
  sessionId: SessionId;
  signal?: AbortSignal;
  traceContext: TraceContext;
}) => Promise<readonly RuntimeContextSection[] | null>;
```

- `null`：Host 不支持 / 当前没有 provider / 无扩展宿主，本次不改变状态。
- 正常数组：交给核心比较；`[]` 且上次存在快照时写 cleared。
- reject / 超时：记 debug（只记耗时与 section 数，不记正文），本次跳过，不推进状态。
- 每次模型请求前只读一次；不做跨请求缓存。必须传当前 turn 的 abort signal 以支持取消。

只对主线程（`taskType === "main_turn"`）读取；子智能体、标题、摘要等旁路请求不读取。

## 核心求值算法

源码位置建议：`runtime/helpers/runtime-context.ts`（纯函数）与 `runtime/methods/context-refresh.ts` 的接入。

1. 读取 provider 得 `sections`（`null`/异常 → 本次不产出 attachment）。
2. 在 `state.turnRequestState.entries` 中从后往前找最后一条 `kind === "attachment"` 且 `metadata.source === "runtime_context"` 的记录，取其 `metadata.runtimeContextSnapshot` 作为 previous。
3. `previous === undefined`（当前活动历史从未有过快照）：
   - sections 为空 → 不写；
   - sections 非空 → 写第一份，intro 为 `The following information describes your current session:`。
4. 有 previous 且 `sections` 与 previous.sections 深相等 → 不写。
5. 有 previous 且 sections 为空 → 写 cleared 正文 `Current runtime context: none. Earlier runtime-context snapshots no longer apply.`，metadata.sections 为空数组（使它成为后续的 previous）。
6. 有 previous 且 sections 非空且不同 → 写完整新快照，intro 为 `The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.`。
7. 写入前转义正文里大小写/空白变体的 `</system-reminder>`，防止提前闭合外层提醒。正文不含 `<system-reminder>` 标签，由 ZCode 投影层统一包装。
8. `persistAnnouncements` 先写库、成功后 `commitTurnRequestEntries` 进 live 历史。写库失败则不提交，下一次请求重新求值。
9. 接入点为 `appendRequestAnnouncements`（turn-loop 在 compact 之后、`prepareRuntimeProviderRequest` 之前调用，且所有正常/重试/续写请求都经过）。

## 持久化与可见性

- 新增强制提醒 source `runtime_context`（`system-reminder/source.ts`）。
- descriptor 使用 `channel: "history_continuity"`、`lifecycle: "resume_history"`、`isMeta: true`，并加入 `NON_MID_CONVERSATION_SYSTEM_SOURCES`，使 provider 投影保持 user-role 独立附件，不冒泡、不被 MCS 合并为 system 消息。
- `systemReminderAttachmentEntry("runtime_context", body)` 上附 `metadata.runtimeContextSnapshot`；落库走现有 `persistRuntimeReminderMessage`：
  - `role: "user"`, `synthetic: true`, `visibility: "model-only"`；
  - `semantics: { origin: "agent_runtime", kind: "system_reminder", source: "runtime_context", uiVisibility: "hidden", providerVisibility: "visible", transcriptVisibility: "hidden" }`。
- 不写顶层 `message.info.source`，避免旧 App 封闭枚举拒绝会话。
- 冷恢复在 `session-history-hydrator.ts` 的 metadata 解析分支保留 `runtimeContextSnapshot`；解析失败按无 previous 处理（下一请求会发完整快照）。
- `cloneRuntimeMessageMetadata` 深拷贝快照 sections，避免共享引用。

## 生命周期

- **压缩**：compact 替换活动历史后由下一次 `appendRequestAnnouncements` 扫描实际保留 entries。旧快照被摘要/删除 → 无 previous → 发完整快照；快照还在保留段且相同 → 不发。因此不需要 `restateContextAfterCompact` 特判。
- **resume**：hydrate 恢复附件与 metadata；不恢复核心内存 tracker。下一请求基于真实历史比较。
- **fork**：父会话快照随消息复制；子会话下一次请求按自己的 provider 结果比较，变化则写新快照。
- **rewind**：cut 后活动历史不包含旧快照则下次重发；之前还有旧快照则以它为 previous。
- **retry**：已提交快照留在历史，比较相同不重复；压缩删除或写库失败才会再写。
- **防抖/合并**：每次模型请求前读取，不在用户输入时写，不用定时器。

## 传输链路（多 provider 扩展 API）

CLI core → Host 反向请求 → 扩展宿主插件取值：

```text
AgentRuntime.readRuntimeContext
  → bootstrap `createRuntimeContextReader`（仿 createReplyLanguageReader）
  → context.requestClient("session/readRuntimeContext", { sessionId, requestContext? })
  → ZCodeAgentService client.onRequest 分支
  → options.resolveRuntimeContext(sessionId, requestContext?)
  → IExtensionsService.readRuntimeContext({ sessionId, requestContext? })
  → Window Host → 扩展进程 extension-host 频道 readRuntimeContext
  → 扩展进程按声明顺序激活并求值所有 runtimeContextProviders
  → 小谱 provider 调本机 QQ 桥读取当前 sections
  → { sections: RuntimeContextSection[] | null }
```

- 新协议方法参数/结果 schema 加在 `shared/src/zcode-protocol/index.ts`，与 `session/readReplyLanguage` 同型：`{ sessionId, requestContext? }` → `{ sections: RuntimeContextSection[] | null }`。
- `requestContext` 是只读请求元信息：`{ turnId, step, modelSelection: { providerId, modelId } }`。`turnId` 是当前 turn 的稳定字符串 id（ZCode 的 TurnId；DSH 用数字 turn）；`step` 是当前模型请求在本 turn 内的 1-based 序号（`modelStepCount + 1`）；`modelSelection` 是本次请求绑定的 provider/model。字段可选，旧调用方仍可只发 `sessionId`。
- CLI 侧读取超时 3,500ms；Window Host 到扩展进程等待上限 2,800ms；扩展进程每个 provider 独立超时 1,500ms。读取失败原样 reject，由 core 跳过本次公告。
- Host 侧 `resolveRuntimeContext` 只在桌面本机注入；远程/Web 未注入时回 `{ sections: null }`。没有任何已声明 provider、或本次所有 provider 都失败/超时/返回非法结果时返回 `{ sections: null }`，不当作清空。
- Window Host 返回的 sections 必须经共享 schema 校验（name 1–128 字符且唯一；text 非空，单段与总长度有上限）。不合法结果视为读取失败（`null`），不写任何东西。

### 通用 provider 注册

- 插件清单 `extension.runtimeContextProviders: [{ id, title? }]` 声明 provider；id 本地唯一。
- 扩展代码在 `activate(ctx)` 中调用 `ctx.runtimeContext.register(id, provider)`；provider 接收 `{ sessionId, requestContext? }`，返回 `{ sections: RuntimeContextProviderSection[] | null }` 或 Promise。未声明的 id 抛 `not-declared`，停用时自动注销。
- 扩展宿主进程在专用 `extension-host` 频道提供 `readRuntimeContext({ sessionId, requestContext? })`；Window Host 调用它，不再借用可见命令。扩展 API 版本升至 1.5.0。
- 多个 provider 并行求值，按扩展注册顺序汇总 sections；单个 provider 的失败/超时/非法返回值跳过，其他 provider 不受影响。重复 section name 的 provider 结果整份跳过；全部 provider 都没有给出数组结果时返回 null。
- 小谱 provider id 为 `aurabot`；真实 QQ 桥是 provider 的后端，不是核心状态的持有者。

## 进程内平台 v1（混合读取）

- `createWorkspaceZCodeApp` 默认创建 core-native `InProcessContextHost`，与扩展 RPC reader 并行读取：
  - core-native v1 内置 `core-time-context` provider（`required: false`），输出 `time_context`：`当前时间（日期/星期/粗粒度时段）；本轮第 N 个模型步骤`，步骤来自 `requestContext.step`；
  - 扩展 RPC 继续提供 `chat_scope / chat_activity / mood / memory / memory_vault / group_context`；`chat_activity` 只提供桥知道的 QQ 互动间隔，`time_context` 不再由桥输出；
  - 合并规则：RPC sections 在前；core-native section 同名时优先 core-native（旧扩展仍带 `time_context` 时不重复）；core-native 新增 sections 追加在后；两侧都 null 才返回 null，任一侧返回数组（含 `[]`）即视为有结果；
  - RPC 失败只 warn 一次并继续用 core-native sections；core-native required 失败向上抛（见下节）；普通 core 错误跳过。
- `ZCODE_DISABLE_INPROCESS_CONTEXT=1|true` 可关闭 core-native host，退回 RPC-only（仍是旧 `time_context` 由桥提供的 v2 行为）。
- 对旧桌面 Host（其 `session/readRuntimeContext` schema 不认识 `requestContext`）：RPC reader 带元数据首次失败时自动回退一次不带元数据的旧请求，并在本 reader 生命周期内记住；新 Host 首次即成功。因此只替换 `zcode.cjs` 时扩展 provider 仍能工作，但旧 Host 下扩展 provider 收不到 `requestContext`。
- 生产 v1 只替换 agent bundle（`zcode.cjs`）；桌面 Host/extension-host 的 `requestContext` 透传需下一次完整桌面构建才生效。

## 受信任进程内 provider 模块（平台 v1.1）

- **来源目录**：默认 `~/.zcode/context-providers/`（可用 `ZCODE_CONTEXT_PROVIDERS_DIR` 覆盖）；仅加载目录直属的 `*.mjs`（跳过 `.` 开头与子目录）。目录在启动时若不存在会被创建为空目录。
- **可选允许列表**：`ZCODE_CONTEXT_PROVIDERS_ALLOW`（逗号分隔文件名或去 `.mjs` 的文件名）设置后只加载列表内模块；缺省加载目录全部 `.mjs`。允许列表在启动时固定，修改后需重启 ZCode；它不是签名校验，只是运行时的名字过滤。
- **信任边界**：模块运行在 ZCode agent 进程内，拥有完整进程权限；只能由运维/开发者显式放置受信任文件，不是沙箱。非受信任第三方插件仍应使用扩展 RPC provider。
- **模块契约**（ESM，默认导出对象或 `activate` 函数）：

```js
// ~/.zcode/context-providers/example.mjs
export default {
  async activate(ctx) {
    ctx.registerProvider({
      id: "example-context",
      order: 50,
      required: false,
      evaluate: ({ requestContext }) => [
        { name: "example_context", text: `本轮第 ${requestContext?.step ?? "?"} 步` },
      ],
    });
    // 需要清理时可用：ctx.effect(() => () => cleanup())
  },
};
```

- 插件 id 固定为 `trusted:<文件名去 .mjs>`；provider id 必须在进程内全局唯一（与内置 `core-time-context` 冲突会使该模块激活失败）。内置 `time_context` 仍始终存在；模块 provider 默认 `order` 与同名 section 规则由 `InProcessContextHost` 处理（模块若声明 `time_context` 且 order 更小，可覆盖内置；undefined/0 在 100 之前）。
- **激活失败隔离**：模块 import 失败/契约不合法/激活失败会记 warn 并跳过该模块，内置 `time_context` 与其它模块不受影响；`required: true` 的 provider 失败仍抛 `RequiredContextProviderError`，经 composite 向上 fail-closed。
- **reload（v1.2 起支持 HMR watcher）**：
  - 默认对受信任目录启动 `fs.watch`（`persistent:false`，150ms 防抖）；直属 `*.mjs` 变化/重命名自动合并重载，`.reload` 标记变化也会触发；下一次 `read()` 等待正在进行的重载完成。`ZCODE_DISABLE_PROVIDER_WATCH=1|true` 可关闭 watcher（此时只有显式 reload 生效）。
  - 显式 reload 仍保留：写/更新 `.reload` 标记（mtime+size）在下一次 `read()` 前触发；或调用 `handle.reload()`。
  - 所有 reload 卸载旧模块、以带 `?v=` 的缓存绕过 URL 重新 import 并激活全部 `.mjs`；watcher 失败时只 warn，显式 reload 仍可用。
- 模块静态依赖仍按 Node ESM 缓存；只有入口文件带缓存绕过查询串，若模块依赖本地 helper，自动/显式 reload 都不能保证 helper 更新，需要重新启动 ZCode。reload 时若新模块 import 失败，上一次成功的旧实例会保留；若逻辑激活失败，旧实例已被 host 卸载（由 host.activate 语义决定），下一次 reload 可修复。
- 诊断 API：`CoreNativeContextHandle.reload()` 可直接触发；`trustedProviders()` 返回当前模块状态（active/failed/error）。日志由 bootstrap logger 输出（加载/重载/失败）。
- 诊断文件/面板：loader 每次加载/重载后写 `~/.zcode/context-providers/.status.json`（`.status.json` 本身不被 watcher 当模块处理；包含 directory/watch/allowlist/modules/updatedAt）；桥 `GET /api/runtime-context-status` 读取该文件并返回 `trustedProviders`，小谱面板「原生运行时上下文」显示受信任模块数、目录、watcher 状态、允许列表与各模块状态/错误。状态文件只是诊断快照，权威状态仍在 core 进程内的 loader。

## 受信任 in-process pre-step hooks（平台 v1.6）

- 受信任模块的 `activate(ctx)` 除 `ctx.registerProvider` 外，还可调用：

```js
ctx.registerPreStepHook({
  id: "example-pre-step",
  order: 50,
  timeoutMs: 1000,
  evaluate: ({ requestContext }) => [`临时提醒：本轮第 ${requestContext?.step ?? "?"} 步`],
});
```

- `evaluate` 返回 `string[]` 或 `{ id?: string; text: string }[]`，`null` 表示本次无临时提醒；支持异步、`AbortSignal`、单 hook 超时（默认 host timeout 250ms）。
- core 在每个主会话模型请求的 runtime_context/请求前公告之后调用 `readPreStepMessages`（仅受信任 in-process，无扩展 RPC 实现）；每条消息以新的 `system-reminder` source `pre_step`（`per_current_turn`）**仅拼入本次 `requestEntries`**：
  - 不写入 `state.turnRequestState.entries` / 会话历史 / runtime_context 快照；
  - 每个模型步骤重新求值（即使内容相同也会重新注入当前请求）；
  - 不参与去重、不重注历史；resume/rewind 后不会复现旧 pre-step 文本；
  - hook 失败/超时/非法结果只 warn 跳过该 hook，不影响其它 hook 或模型请求；不做 required fail-closed；
  - 只对 `main_turn` 生效（与 runtime_context 一致）；subagent 暂不调用。
- 多个 hook 按 `order`（默认 0）再按注册顺序串行合并输出；输出文本按原样进入当前请求的 user 侧 reminder。
- 扩展 provider/扩展 RPC 暂不支持 pre-step；`ZCODE_DISABLE_INPROCESS_CONTEXT=1` 时 core-native host 不存在，pre-step 也不可用。

## 错误与失败语义（Phase 3）

- `null`：没有 provider、或本次没有 provider 给出数组结果 → 跳过本次，不清空旧快照。
- `[]`：provider 明确给出空 sections → 写 cleared（若历史中有快照）。
- 可选 provider / 普通 provider 的任何异常、超时、非法结果：仍按“跳过本次”处理，旧快照保留。
- **required（fail-closed）对受信任 in-process provider 与受控 extension provider 开放**：
  - `InProcessProviderRegistration.required: true` 的 provider 失败、超时、结果非法或 section 重名时，host 抛 `RequiredContextProviderError`（`code: "REQUIRED_CONTEXT_PROVIDER_FAILED"`，带 `providerId`）；
  - core `readCurrentRuntimeContext` 只放行这一类错误：直接抛出，turn 在发出模型请求前失败（不写快照、不继续请求）；其它异常仍只记 debug 跳过；
  - 端口返回值仍是 `sections[] | null`，required 失败以带 code 的异常表达，不改变旧 RPC 兼容。
- **受控 extension provider required（v4）**：
  - 清单 `extension.runtimeContextProviders[]` 可声明 `required: true`；但只有 `ZCODE_REQUIRED_CONTEXT_PROVIDERS`（逗号分隔的 `providerId` 或 `pluginId:providerId`）允许时才是 required，未列入的仅 warn 并降级 optional（默认没有 extension required）。
  - registry 在 required provider 未激活、未注册、失败、超时、返回非法结果、返回 `failure` 或 section 重名时，返回 `{ sections: null, failure: { required: true, pluginId, providerId, message } }`；不再把它静默作为 optional 跳过。
  - 该 failure 经 extension-host 通道 → `windowHostExtensions` 抛 `RequiredRuntimeContextProviderError` → desktop Host `resolveRuntimeContext` → `zcodeAgentService` 捕获后返回 `{ sections: null, requiredFailure: { providerId, message } }` → bootstrap RPC reader 抛 core `RequiredContextProviderError` → core 在模型请求前 fail-closed。
  - `requiredFailure` 是 `session/readRuntimeContext` 结果的可选字段；旧 Host 不返回它、旧 CLI 忽略它（旧 Host 下 extension required 不可用，符合向后兼容）。
  - extension 请求仍有 Host 侧 2.8s / registry 1.5s 超时；required 失败不写快照、不发模型请求，错误经 turn error 包装（用户文案仍可能是通用 `Turn execution failed`）。
- 这也意味着 `readRuntimeContext` 的一次调用可能“成功但没有变化”“成功且清空”“失败但跳过”“required 失败并拒绝 turn”四种结果；调用方必须按上述规则处理，不能把所有空结果都当成失败。

## 测试要求

1. 首次非空发一份；相同 sections 不写；名称相同但 text 变化/顺序变化发完整新快照；空 sections 发 cleared；从未有过且为空不写。
2. provider 返回 `null` / reject / 超时：不写、不清空、不推进状态；下一次成功仍按 previous 比较。
3. 连续工具批次/模型请求：`runtime-context` 只在变化时追加；每次请求前均重新调用 provider（spy 次数）。
4. 压缩（手动/自动/reactive）：快照被移除则重注；保留且相同不重复；摘要里旧版本会被新快照声明取代。
5. resume / fork / rewind / retry：metadata 冷恢复与历史比较一致。
6. 投影：provider 消息为 user-role `<system-reminder>`（经 MCS 也不能变成 system），DB 记录 `agent_runtime/system_reminder/uiVisibility:hidden`，不出现在真实用户消息流。
7. 回归：`buildRuntimeContextAnnouncements` 纯预览保持同步无 provider 读取；其他公告（date/model/environment/style/language/instructions）不变。
8. 端到端：扩展 `sessions.sendToSession` → 运行时每步读 provider → 实际发出请求包含快照；真实用户消息正文干净。
