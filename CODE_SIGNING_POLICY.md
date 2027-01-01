# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

This policy applies to the Windows builds of this repository: `https://github.com/ANDDSE/ZCode`.

## Signed artifacts

Release Windows installers and the project-owned executables and libraries inside them are intended to be code signed through SignPath Foundation once the project is accepted. The SignPath Foundation certificate is issued to SignPath Foundation, so Windows shows **SignPath Foundation** as the publisher of signed artifacts.

Third-party components that are redistributed unchanged keep their own signatures and licenses. Upstream ZCode components that are not built from this repository may remain unsigned; see the release notes for the exact scope of each release.

## Team roles

This is a small OSS fork maintained by a single maintainer; the same person currently holds all three roles and signs off each release:

- **Authors** (trusted to modify source without additional review): [@ANDDSE](https://github.com/ANDDSE)
- **Reviewers** (review changes from non-committers): [@ANDDSE](https://github.com/ANDDSE)
- **Approvers** (approve each signing request after checking the release): [@ANDDSE](https://github.com/ANDDSE)

All contributors must enable multi-factor authentication on GitHub and SignPath. Signing requests are manual and must be approved by an Approver for each release.

## Build and provenance

- Source and build scripts are in this repository; the upstream project is [zai-org/ZCode](https://github.com/zai-org/ZCode) (Apache-2.0).
- The release branch is `oss/signpath-v4.2.0` for the current release line.
- Signed artifacts are intended to be produced by the repository's GitHub-hosted Windows build workflow; each release notes the source commit and SHA-256 digests.
- This repository is a derivative fork of ZCode and is not the official Z.ai release channel. The fork's changes are documented in the release notes and commit history.

## Privacy and user rights

See [PRIVACY.md](./PRIVACY.md). In short: ZCode is a local-first desktop application; it sends prompts, relevant workspace context and tool results to the model provider you configure in order to answer your requests. It does not sell user data. You can remove local sessions and application data from your machine and disconnect/change your model provider at any time.

## Reports

If you believe a signed artifact violates this policy or the SignPath Foundation conditions, open an issue in this repository or contact the maintainer through the GitHub profile above. Security reports should avoid posting secrets or personal data publicly.
