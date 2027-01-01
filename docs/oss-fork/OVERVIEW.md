# Fork overview — what changed and how it works

This repository is a community OSS fork of [zai-org/ZCode](https://github.com/zai-org/ZCode), based on **ZCode 4.2.0** (Apache-2.0). It is not the official Z.ai distribution.

The fork focuses on making **runtime context** a first-class, core-managed capability for agent sessions, and on producing verifiable Windows builds. It does not modify the upstream product model or backend services beyond what is needed for these capabilities.

## Feature summary

| Area | What the fork adds |
|---|---|
| Runtime context snapshots | Before each model request, core reads the current runtime context and maintains a `runtime_context` snapshot in conversation history. The snapshot contains core-native sections (for example `time_context`) plus sections supplied by configured providers, and is only rewritten when its content changes. |
| Trusted in-process providers | Trusted modules in `~/.zcode/context-providers/*.mjs` can register providers with `ctx.registerProvider({ id, order, required?, timeoutMs?, evaluate })`. They run inside the ZCode agent process, are hot-reloaded when files change, and are diagnosed through `.status.json` and the bridge status endpoint. |
| Extension runtime contexts | Extensions can declare `extension.runtimeContextProviders[]` in their manifest and register providers over the extension runtime-context API. Required extension providers fail closed when listed in the required-provider allowlist. |
| Pre-step reminders | Trusted modules can register `ctx.registerPreStepHook({ id, order, timeoutMs, evaluate })`. The returned messages are injected only into the **current model request** as `pre_step` reminders; they are never written to conversation history. |
| Release pipeline | Full electron-builder afterPack checks, a fast in-place `app.asar` sourcemap scrub, and a GitHub Actions Windows x64 release workflow. |

## Architecture

### Runtime context path

```
turn loop (before each model request)
  └─ appendRequestAnnouncements()
       ├─ resolveSessionContextAnnouncement()       upstream session context
       ├─ readCurrentRuntimeContext()
       │    └─ runtime.readRuntimeContext()         port provided by bootstrap
       │         └─ createCompositeRuntimeContextReader()
       │              ├─ core-native provider        InProcessContextHost
       │              │    ├─ built-in sections      e.g. time_context
       │              │    └─ trusted modules       ~/.zcode/context-providers/*.mjs
       │              └─ extension RPC providers    extension runtimeContextProviders
       │                   (required failures propagate; see below)
       ├─ buildRuntimeContextAnnouncement()         diff vs previous snapshot
       ├─ persistAnnouncements()                    written to history only when changed
       └─ readCurrentPreStepMessages()              trusted pre-step hooks
            └─ returned as request-only entries      never persisted
```

Key files:

- `apps/zcode-cli/packages/core/src/runtime/helpers/in-process-context-host.ts` — plugin lifecycle, provider registration and evaluation, pre-step hook execution, diagnostics.
- `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-context.ts` — section normalization and snapshot building.
- `apps/zcode-cli/packages/core/src/runtime/methods/context-refresh.ts` — request-time reads, snapshot persistence, pre-step entry construction.
- `apps/zcode-cli/packages/core/src/runtime/methods/turn-loop.ts` — appends ephemeral pre-step entries to the current request only.
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/core-native-context.ts` — enables the in-process host and exposes the core-native provider / pre-step reader.
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/trusted-provider-loader.ts` — loads trusted provider modules, handles HMR and allowlisting, writes `.status.json`.
- `packages/desktop/src/extension-host/*`, `packages/shared/src/extension-host/*`, `packages/services/src/extensions/*` — extension manifest/API and required-provider failure propagation.
- `apps/zcode-cli/packages/core/src/system-reminder/source.ts` — adds the `pre_step` per-request source.

More design detail is in [runtime-context.md](../../apps/zcode-cli/docs/design/v2/runtime-context.md).

### Trusted module contract

A trusted module is an ES module in `~/.zcode/context-providers/` that exports either `activate(ctx)` or a default function receiving `ctx`:

```js
export default {
  activate(ctx) {
    ctx.registerProvider({
      id: "my-provider",
      order: 50,
      required: false,
      timeoutMs: 1500,
      evaluate: async ({ sessionId, requestContext }) => {
        return [{ name: "my_section", text: "..." }];
      },
    });

    ctx.registerPreStepHook({
      id: "my-pre-step",
      order: 50,
      timeoutMs: 1000,
      evaluate: ({ requestContext }) => [`Current step: ${requestContext?.step ?? "?"}`],
    });
  },
};
```

Environment variables:

| Variable | Purpose |
|---|---|
| `ZCODE_CONTEXT_PROVIDERS_DIR` | Override the trusted module directory. |
| `ZCODE_DISABLE_PROVIDER_WATCH` | Disable the filesystem watcher for trusted modules. |
| `ZCODE_CONTEXT_PROVIDERS_ALLOW` | Optional allowlist for trusted module files (comma-separated). |
| `ZCODE_DISABLE_INPROCESS_CONTEXT=1` | Emergency kill switch for the in-process context host. |
| `ZCODE_REQUIRED_CONTEXT_PROVIDERS` | Allowlist of extension providers allowed to be fail-closed required (`providerId` or `pluginId:providerId`). |

The `.status.json` file in the provider directory and the bridge `/api/runtime-context-status` endpoint expose which module files are active, their registrations, and recent evaluations.

### Extension required-provider semantics

1. An extension manifest may declare `extension.runtimeContextProviders: [{ id, required: true, ... }]`.
2. A provider is treated as fail-closed **only** when it is listed in `ZCODE_REQUIRED_CONTEXT_PROVIDERS`; otherwise it is downgraded to optional with a warning.
3. If a required provider fails to evaluate, core raises a `RequiredContextProviderError`; the failure is transported across the host RPC and the model request is not sent.

### Pre-step reminders

- Returned messages enter only the current request's `requestEntries` with source `pre_step`.
- They are not stored in `state.turnRequestState.entries`, not written to the database, and not re-injected after resume/rewind/compaction.
- Failures/timeouts skip the hook; pre-step hooks are optional capability, not fail-closed.
- Supported for trusted in-process modules only (no extension RPC pre-step API yet).

## Testing

Core tests covering the runtime-context/pre-step path:

```powershell
pnpm --filter @zcode/core build
pnpm --filter @zcode/core exec vitest run tests/in-process-context-host.test.ts tests/in-process-context-host-runtime.test.ts tests/runtime-context-provider.test.ts tests/runtime-context-snapshot.test.ts tests/system-reminder-source.test.ts
pnpm --filter @zcode/bootstrap typecheck
pnpm --filter @zcode/bootstrap exec vitest run tests/core-native-context.test.ts tests/trusted-provider-loader.test.ts
```

Build and packaging tests:

```powershell
pnpm --filter @zcode/desktop exec vitest run tests/packagedSourcemapCleanup.test.ts
```

## Known limitations

- Trusted modules are loaded by path from `~/.zcode/context-providers/`; module code is not signature-verified by the loader. Only enable modules you trust.
- Pre-step hooks are supported only for trusted in-process modules. There is no extension RPC pre-step API.
- `ZCODE_REQUIRED_CONTEXT_PROVIDERS` is an environment allowlist; there is no UI yet.
- Windows releases are currently unsigned; SignPath Foundation signing is pending review.
- The fork tracks upstream ZCode 4.2.0; upstream changes after that base are not automatically merged.
