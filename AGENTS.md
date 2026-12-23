# OpenAgents — notes for coding agents

## Branches

| Branch | What it is | What a push does |
|---|---|---|
| `develop` | The open-source, self-hostable mainline. Default branch; all PRs target it. | Preview at workspace-preview.openagents.org (see `workspace/AGENTS.md`); npm publish of the agent connector on version bumps. |
| `release` | Self-hosted release track. Always a fast-forward of `develop`; each release is tagged `workspace-vX.Y.Z`. | Nothing deploys. Vercel skips it on purpose. |

Never push directly to `release`; a ruleset blocks it.

The hosted openagents.org product is no longer built from this repo. Since 2026-12-22 it lives in a separate
repository, `acenta-ai/openagents-cloud`, that pulls from `develop`. That repository is public but is not the
open-source project: hosted-only code stays there and is not copied back here. The old `openagents-release` branch here is frozen and will be removed;
don't open PRs into it.

## What belongs where

- **This repo must stay open-source and self-hostable.** Don't add openagents.org-only features to it: analytics or tracking (PostHog, GA), the API credits campaign or pilot grants, platform growth or marketing tools, hosted-only integrations, or hardcoded openagents.org infrastructure that a self-hoster can't override. Those belong in the private hosted repository.
- **Core work lands here first.** The hosted product picks it up from `develop`, so a change merged here is not live on openagents.org until the hosted repository pulls it in.
- Optional third-party integrations that self-hosters can use with their own credentials stay in `develop`, gated by env vars. Example: BrowserFabric through `BROWSERFABRIC_API_KEY`, which falls back to local Playwright when unset.
- Clients (the agent connector, SDK and launcher) default to openagents.org so hosted onboarding has no setup. Every endpoint must also be overridable for self-hosting, and the override must be documented.
- The Python SDK (`pip install openagents`: network core, mods, LLM providers, tools, Studio) lives in `openagents-org/openagents-sdk`, not here. Make SDK changes there; CI rejects an `sdk/` folder in this repo. The backend's ONM modules are its own copy in `workspace/backend/openagents/core/`.
- Don't delete or rewrite alembic migrations on `develop`, even for removed hosted features. The chain is linear and production databases depend on it.

## Cutting a self-hosted release

`gh workflow run selfhost-release.yml -R openagents-org/openagents -f version=X.Y.Z` (optional `-f ref=<develop sha>`). It:

- fast-forwards `release` to that `develop` commit,
- tags `workspace-vX.Y.Z`,
- pushes `ghcr.io/openagents-org/openagents-workspace-backend:X.Y.Z` (and `:latest` unless it's a pre-release such as `1.0.0-rc.1`),
- creates a GitHub Release.

Self-hosters build the frontend from source with `workspace/docker-compose.prod.yml`, because its API URL is baked in at build time. Self-hosting docs are in `workspace/README.md`.

## Other release tracks

- Agent connector (`@openagents-org/agent-launcher` on npm): version bump merged to `develop` → `agent-connector.yml`.
- Launcher installers: tag `launcher-v*` / `desktop-v*` on `develop` → `desktop-build.yml` builds, signs and publishes them here. A tagged build packs the **hosted** Workspace front end, not this repository's: it takes the build the hosted repository last published to the bundle feed (`packages/launcher/scripts/fetch-hosted-bundle.mjs`, signature-checked). So release the hosted front end first, then tag. A manual run builds the open-source front end unless `hosted_frontend` is ticked, and publishes nothing.

## Repo conventions

- Commits must not contain `Co-Authored-By:` lines; CI rejects them.
- Push over HTTPS with `gh`; the shared SSH key can't push to this repo.
