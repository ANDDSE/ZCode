# Changelog

This changelog tracks changes made by the **ZCode OSS fork** relative to its upstream base. For upstream ZCode history see the upstream repository and the README section "更新". The fork is based on ZCode 4.2.0 (Apache-2.0).

## v4.2.0-oss.1 — 2027-01-01 (initial public release, unsigned)

First public release of the community OSS fork. Windows x64 NSIS installer, published at <https://github.com/ANDDSE/ZCode/releases/tag/v4.2.0-oss.1>. **Unsigned** — SignPath Foundation application pending.

### Runtime context platform

- Core-managed runtime context snapshots (`runtime_context`) built before each model request; core-native `time_context` section plus sections from configured providers; snapshot history deduplicated by content.
- In-process context host (`InProcessContextHost`) with provider registration, lifecycle, per-provider timeout, diagnostics and effect disposal.
- Generic extension runtime-context provider API; extension manifest `extension.runtimeContextProviders[]`.
- `required` provider support with fail-closed semantics, gated by `ZCODE_REQUIRED_CONTEXT_PROVIDERS`; required failures propagate across the extension-host RPC and prevent the model request.
- Trusted in-process provider modules loaded from `~/.zcode/context-providers/*.mjs`; allowlist (`ZCODE_CONTEXT_PROVIDERS_ALLOW`), hot reload via filesystem watcher, explicit reload marker, `.status.json` diagnostics, and `ZCODE_DISABLE_INPROCESS_CONTEXT=1` kill switch.
- Trusted pre-step hooks (`ctx.registerPreStepHook`): messages injected only into the current model request as source `pre_step`, never persisted or replayed.
- Design doc: `apps/zcode-cli/docs/design/v2/runtime-context.md`.

### Desktop / build

- Release build completes the full electron-builder afterPack phase, including native resource checks, node-pty/CUA asset assertions, Windows update-signature checks and fuses.
- Fast in-place `app.asar` sourcemap scrub (`ZCODE_FAST_PACKAGED_SOURCEMAP_SCRUB=1`) avoids extract/repack while preserving offsets; falls back to extract/repack when `.map` files exist or byte lengths would change.
- Windows prebuilt zip extraction in the build preparation scripts uses the system `tar.exe` (bsdtar) instead of `powershell.exe Expand-Archive`, making the build reproducible on GitHub-hosted Windows runners.
- GitHub Actions workflow `.github/workflows/release-windows.yml` builds the Windows x64 installer on `windows-2022` and uploads an unsigned artifact (`zcode-windows-x64-unsigned`).

### Documentation, signing and privacy

- Added `CODE_SIGNING_POLICY.md`, `PRIVACY.md`, and fork documentation under `docs/oss-fork/`.
- Added `CONTRIBUTING.md`, `SECURITY.md`, issue/PR templates and `CODEOWNERS`.
- README now leads with fork scope, release status, branch layout and build instructions; upstream documentation follows.

### Release metadata

- Release tag: `v4.2.0-oss.1` → commit `4408bbb`.
- Detailed fork history: branch `oss/signpath-v4.2.0` (head `e93cea1` at time of writing); integration line: `main` (upstream main + fork integration commit).
- Installer SHA-256 (release asset `ZCode-4.2.0-win-x64.exe`, 203,748,426 bytes):
  `52ccb5b59fd6e5291d49eedbc9313bad3fe703f5f75dce582f268f41e6906e4a`
- Signed status: **not signed**; expected publisher after SignPath approval: SignPath Foundation.

## Authorship

All fork commits are authored by `ANDDSE <zzzz_6968@qq.com>`. Upstream commits in the upstream history keep their original authors.
