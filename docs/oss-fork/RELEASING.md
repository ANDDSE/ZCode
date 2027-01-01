# Building and releasing (Windows x64)

This page documents how the fork builds and publishes Windows releases and the current code-signing status.

## Current release state

| Item | Value |
|---|---|
| Release | `v4.2.0-oss.1` — <https://github.com/ANDDSE/ZCode/releases/tag/v4.2.0-oss.1> |
| Installer | `ZCode-4.2.0-win-x64.exe` (NSIS, x64) |
| Signature | **Unsigned** (pending SignPath Foundation review) |
| Signing route | SignPath Foundation (free open-source signing; publisher on signed releases will be "SignPath Foundation") |
| Release branch/tag | branch `oss/signpath-v4.2.0`; tag `v4.2.0-oss.1` → `4408bbb` |
| Initial public release notes | See the GitHub release page and [CHANGELOG.md](../../CHANGELOG.md) |

The initial public release is unsigned. It exists both as the first downloadable build and as the "already released in the form to be signed" prerequisite for the SignPath Foundation application. After approval, release workflows will be extended to submit the Windows artifacts to SignPath and publish signed files.

## GitHub Actions workflow

Workflow file: [`.github/workflows/release-windows.yml`](../../.github/workflows/release-windows.yml)

- Runner: `windows-2022` (GitHub-hosted; includes Visual Studio 2022 for the runtime host build).
- Toolchain: Node.js `24.14.0`, pnpm `10.33.2`.
- Steps: checkout → install (`pnpm install --frozen-lockfile`, one retry on a transient Windows link race) → `pnpm --filter @zcode/desktop run bundle -- --os win --arch x64` → collect installer/blockmap/`latest.yml`/`SHA256SUMS` → upload artifact `zcode-windows-x64-unsigned`.
- Environment: `ZCODE_ENV=production`, `ZCODE_PREVIEW_IDENTITY=0`, `ZCODE_FAST_PACKAGED_SOURCEMAP_SCRUB=1`, and a Windows PowerShell 5.1 module-path setting for legacy scripts.
- Trigger: manual `workflow_dispatch` on the selected ref (`oss/signpath-v4.2.0` for the current line).
- Successful run used for the fork's CI evidence: <https://github.com/ANDDSE/ZCode/actions/runs/53168696296> (head at the time: `7de3c85`, later rewritten to `e93cea1` with identical content).

The workflow produces an **unsigned** artifact. The installer attached to release `v4.2.0-oss.1` was built locally from the same source tree with the same `bundle` command and verified for afterPack/sourcemap cleanup; artifact and release asset byte sizes can differ slightly because of build environment/timestamp metadata.

## Local build (Windows x64)

Prerequisites: Windows x64, Node.js 24.14.0, pnpm 10.33.2, Git, Visual Studio 2022 C++ build tools (CMake needs the VS 2022 generator).

```powershell
pnpm install --frozen-lockfile
$env:ZCODE_ENV = 'production'
$env:ZCODE_PREVIEW_IDENTITY = '0'
$env:ZCODE_FAST_PACKAGED_SOURCEMAP_SCRUB = '1'
pnpm --filter @zcode/desktop run bundle -- --os win --arch x64
```

Output: `packages/desktop/dist/ZCode-4.2.0-win-x64.exe` (plus `.blockmap` and `latest.yml`).

Notes:

- `bundle` runs `prepare:runtime-assets` (agent bundle, Windows runtime host, native search tools, preinstalled entry shim) and the desktop production build before invoking electron-builder.
- `ZCODE_FAST_PACKAGED_SOURCEMAP_SCRUB=1` enables the fast in-place `app.asar` sourcemap scrub. If the archive contains `.map` files or the scrub cannot preserve byte lengths, the build falls back to the original extract/repack path.
- Full afterPack assertions (native resource policy, node-pty prebuild, CUA assets, Windows update signature, install manifest, fuses) must pass; a release is not published if any assertion fails.

## Verifying a release

1. Compare the downloaded installer hash with `SHA256SUMS` from the release:
   ```powershell
   Get-FileHash .\ZCode-4.2.0-win-x64.exe -Algorithm SHA256
   ```
2. Until SignPath signing is live, `Get-AuthenticodeSignature` reports `NotSigned`; this is expected for `v4.2.0-oss.1`.
3. After signing is integrated, verify with:
   ```powershell
   Get-AuthenticodeSignature .\ZCode-4.2.0-win-x64.exe | Format-List Status, StatusMessage, SignerCertificate
   signtool verify /pa /tw .\ZCode-4.2.0-win-x64.exe
   ```
   Signed releases are expected to show **SignPath Foundation** as publisher (certificate issued to SignPath Foundation by SignPath.io).

## Signing integration (planned, pending approval)

- SignPath Foundation application submitted 2027-01-02; contact-detail correction sent to `support@signpath.io` on 2027-01-02 02:53 (from the applicant's mailbox). Approval is manual and not guaranteed.
- After approval, the Windows pipeline must be extended for **two-stage NSIS signing**:
  1. submit the project-owned binaries in `win-unpacked` (including `ZCode.exe`, runtime host, installer helper, shim and generated uninstaller) to SignPath;
  2. rebuild the NSIS installer using the signed inputs, then submit the final installer for signing.
- The signing steps must be gated on SignPath project/policy configuration and an Actions secret token; the repository will continue to build unsigned artifacts when signing is not configured.
- `latest.yml` / blockmap / `SHA256SUMS` must be regenerated from the final signed installer. Signing integration will be added only after the SignPath organization/project/signing policy and artifact configuration exist.

## Release checklist (for maintainers)

- [ ] Changes tested on Windows; `pnpm --filter @zcode/core exec vitest ...` and affected desktop tests pass.
- [ ] `main` and `oss/signpath-v4.2.0` reflect the intended source; `CHANGELOG.md` updated.
- [ ] Pushing a release tag / running the workflow on the release branch succeeds; artifact reviewed.
- [ ] Unsigned (current): attach installer, `.blockmap`, `latest.yml`, `SHA256SUMS`; state unsigned status and SHA-256 in release notes.
- [ ] Signed (after SignPath approval): verify Authenticode/status, signer identity and timestamp; regenerate `latest.yml`, blockmap and checksums; verify clean-install launch.
- [ ] Release notes link the [code signing policy](../../CODE_SIGNING_POLICY.md) and [privacy policy](../../PRIVACY.md), and state the source commit.
