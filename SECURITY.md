# Security policy

## Supported versions

This fork currently maintains the **ZCode 4.2.0 OSS line** (`4.2.0-oss.x`, currently `v4.2.0-oss.1`). Older upstream versions and upstream branches are not maintained here; report upstream issues to [zai-org/ZCode](https://github.com/zai-org/ZCode).

## Reporting a vulnerability

**Please do not report security vulnerabilities in public issues, pull requests or discussions.**

Use GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab: <https://github.com/ANDDSE/ZCode/security>
2. Click **Report a vulnerability** (private vulnerability reporting is enabled for this repository).
3. Describe the issue, affected versions/commits, reproduction steps and impact. Remove unrelated personal data and secrets.

If private reporting is unavailable for any reason, open a public issue that contains **no vulnerability details** and asks the maintainer for a private channel.

## What to expect

- This is a small volunteer-maintained fork; reports are handled on a best-effort basis.
- We aim to acknowledge reports and assess impact, then coordinate a fix and disclosure.
- Please give us a reasonable opportunity to fix the issue before public disclosure.

## Scope

In scope includes the fork's changes and release artifacts:

- runtime-context host, trusted provider loader, pre-step hooks;
- extension runtime-context provider API/required-provider failure handling;
- build/release scripts and the GitHub Actions workflow;
- issues in the fork's public releases or repository configuration (e.g. leaked secrets).

Problems that exist only in upstream ZCode should be reported upstream as well; the fork may still backport a fix if practical.

## Secrets and local data

Do not include real QQ tokens, API keys, session dumps, chat logs, personal prompts or other private data in reports. If you think a secret was committed to this repository, report it privately immediately so it can be rotated/removed from history.
