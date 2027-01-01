# Contributing to the ZCode OSS fork

Thanks for your interest. This is a small community fork of [zai-org/ZCode](https://github.com/zai-org/ZCode). Contributions are welcome through GitHub issues and pull requests.

## Before you start

- This fork is based on ZCode 4.2.0 and focuses on runtime-context/pre-step capabilities and reproducible Windows builds. Upstream product changes should normally be proposed upstream first.
- Please read the [Code of Conduct / code signing policy](CODE_SIGNING_POLICY.md) and [Privacy policy](PRIVACY.md) before contributing.
- Do not include secrets, tokens, private QQ bot/config data, or personal data in issues, PRs, commits or test fixtures.
- All contributors must have multi-factor authentication enabled on GitHub. Signing requests are approved by a maintainer listed in [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md).

## Reporting an issue

Use GitHub Issues (enabled for this repository). A good report includes:

- what you expected and what happened;
- exact steps to reproduce;
- ZCode version, Windows version, Node/pnpm versions when relevant;
- relevant logs with secrets and personal information removed;
- whether the issue is reproducible with a clean profile.

Security vulnerabilities: **do not open a public issue** — follow [SECURITY.md](SECURITY.md).

## Pull requests

- Keep changes focused and explain the problem and approach in the PR description.
- Build and test on Windows where the change affects desktop/release code.
- Update documentation and `CHANGELOG.md` when behaviour or release steps change.
- Link related issues.

### Branches

| Branch | Use |
|---|---|
| `main` | Integration line; upstream history plus current fork changes. |
| `oss/signpath-v4.2.0` | Detailed history/release branch for the v4.2.0 OSS line; SignPath application references this branch. |
| feature branches | Create from `main` (or the release branch when fixing the current release line). |

Do not force-push shared branches or rewrite upstream history. Maintainers may rebase/merge as needed for a clean history.

## Development setup

Follow the upstream README below the fork section for full development setup (Node.js 24.14.0, pnpm 10.33.2). Typical commands:

```powershell
pnpm install --frozen-lockfile
pnpm --filter @zcode/core build
pnpm --filter @zcode/core exec vitest run tests/in-process-context-host.test.ts tests/in-process-context-host-runtime.test.ts tests/runtime-context-provider.test.ts tests/runtime-context-snapshot.test.ts tests/system-reminder-source.test.ts
pnpm --filter @zcode/bootstrap typecheck
pnpm --filter @zcode/bootstrap exec vitest run tests/core-native-context.test.ts tests/trusted-provider-loader.test.ts
pnpm --filter @zcode/desktop exec vitest run tests/packagedSourcemapCleanup.test.ts tests/extensionRegistryRuntimeContext.test.ts
```

For release builds see [docs/oss-fork/RELEASING.md](docs/oss-fork/RELEASING.md).

## Code signing and release policy

- Only maintainers listed as Authors/Reviewers/Approvers in [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) may approve releases or signing requests.
- Never commit certificates, private keys, API tokens or signing secrets.
- Release automation is in `.github/workflows/release-windows.yml`; signed-release steps (after SignPath approval) are documented in [docs/oss-fork/RELEASING.md](docs/oss-fork/RELEASING.md).
- The current public release is unsigned; see the release notes.

## License

By contributing you agree that your contributions are licensed under the Apache License 2.0 (the repository license). You retain copyright in your contributions; upstream copyright remains with the upstream authors.
