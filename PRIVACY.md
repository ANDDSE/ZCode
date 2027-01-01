# Privacy policy

This privacy policy describes the **ZCode OSS fork** maintained at <https://github.com/ANDDSE/ZCode>. The fork is based on the open-source ZCode project from [zai-org/ZCode](https://github.com/zai-org/ZCode) (Apache-2.0) and is not the official Z.ai distribution. Upstream components retain their own behavior and privacy terms.

## Local-first application data

ZCode is a desktop AI development environment. To work on your machine it stores data locally, including:

- conversations, prompts, messages, tool calls and tool results;
- workspace paths and context that you attach to a conversation;
- settings, provider and login configuration, and cached application data;
- optional logs and diagnostic data.

Local data remains on your computer unless you choose to send it (for example, as a prompt to a model provider or in a feedback report). You can delete conversations and application data from the application or by removing the corresponding local data files. Removing them may be irreversible.

## Network transfers you initiate

- **Model providers.** When you send a message or run an agent task, ZCode sends the prompt, relevant conversation/workspace context and tool results needed for that request to the model provider you configured (for example Z.ai / BigModel, or a custom provider endpoint). That provider processes the data under its own terms and privacy policy. Do not send data to a provider you do not trust.
- **Account sign-in.** If you sign in to Z.ai/BigModel or another provider, authentication requests go to that provider's OAuth service. Credentials and tokens are handled according to the provider's policy and stored locally by the application's credential store.
- **Updates and remote resources.** The application may contact the update or resource endpoints configured for its build to check for new versions and download assets. Like any HTTP request, these contacts expose normal network metadata (for example IP address and user agent) to the endpoint operator.

## Telemetry, diagnostics and feedback

This fork does not add new telemetry collection beyond the upstream ZCode behavior. Upstream ZCode includes operational/telemetry and optional feedback/diagnostic features; see `docs/monitoring/event-report-privacy.md` and `packages/shared/src/feedback-privacy/CONTRACT.md` in this repository for the sanitization boundaries implemented in the source. In particular, the upstream implementation redacts error text from event-report payloads and documents what is sent. If you do not want diagnostic or feedback data sent, do not submit feedback or diagnostic reports, and disable any corresponding setting the application offers. The fork's changes (core-managed runtime context, pre-step reminders, and the local context bridge) operate locally inside the application process.

## What we do not do

- We do not sell personal data.
- We do not use your local files or conversations for advertising.
- This fork does not add an analytics service, tracking SDK, or remote code execution channel beyond the upstream application and the model/update endpoints you configure.

## Third-party components

The packaged application includes third-party open-source components (for example Electron, Node.js, runtime libraries and bundled tools). Their licenses are included in the release's notices and third-party directories. Some features may call third-party services you choose to use; those services have their own privacy policies.

## Security and data retention

Local data is retained until you delete it or remove the application data directory. Data sent to a model provider or other remote service is retained according to that service's policy. No method of storage or transmission is perfectly secure; use the application only with data and providers you are authorized to use.

## Changes and contact

This policy may be updated as the fork changes; the current version is maintained in this repository. For privacy questions or requests, contact the maintainer through <https://github.com/ANDDSE>. Security reports should avoid including secrets or personal data in public issues.
