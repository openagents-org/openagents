# OpenAgents Jam setup handoff

Branch `codex/jam-setup-page` targets `develop`. The starting point is `746b78f5e`, which introduced the private setup page. This iteration adds conversation and artifact selection, a gallery, and a guest preview before publication.

## Run the demo

From `workspace/frontend`, install dependencies with `npm ci` if needed, then run:

```sh
npx next dev --webpack --hostname 127.0.0.1 --port 4187
```

Open [the local Jam session](http://127.0.0.1:4187/design-preview/jam-session). The development route uses a synthetic Codex session with 1,052 messages and 18 sample artifacts. It works without a backend and follows the workspace theme.

1. In **Messages**, search for **duplicate replies**. Select the exchange, expand it, and deselect one message. The review panel should show only the remaining message.
2. In **Artifacts**, open the thumbnail for `guest-offline.png`. Browse the filtered gallery using **Next** or the arrow keys. Opening a preview should leave the selection unchanged. Check the file and switch to **List** to verify that selection persists.
3. In **Settings**, edit the title, opening message and guest permissions. Open **Preview as guest** and verify the selected messages, their order, the opening message and the selected artifacts. On phones, open **Review selection** first.

## Real setup and publication

An agent following [the Jam skill instructions](../backend/app/services/share_instructions.md) stages eligible messages and filenames via `POST /v1/jam/setup`. The owner opens the returned private setup link. Its fragment supplies the credential for reading and confirming the draft. Draft links expire after one hour.

**Create jam** sends the chosen indices and settings to `POST /v1/jam/setup/confirm`. The backend preserves source order and accepts an edited opening message. Older clients that omit the opening message retain the original. The agent then retrieves the confirmed selection, connects the launcher and uploads the approved files.

- Real drafts accept up to **40 excerpts and 40 filenames**. Each excerpt is limited to 8,000 characters, with 60,000 characters total including the opening message. Supporting full real-session imports remains separate work.
- The setup API receives filenames before approval. On a real draft, the owner chooses a matching local file to inspect its contents on their device. That preview choice does not upload the file or select it for sharing. Demo thumbnails use bundled fixtures. Text previews display up to 128 KB.
- Guest requests currently require a connected Claude Code agent. The mock Codex session demonstrates sharing and review.

## Code map

| Area | Entry point |
| --- | --- |
| Owner setup, selection, access and confirmation | [jam-setup.tsx](../frontend/components/share/jam-setup.tsx) |
| Message search, exchange grouping and selection | [picker](../frontend/components/share/jam-conversation-picker.tsx), [grouping helpers](../frontend/lib/jam-exchanges.ts) |
| Artifact gallery, list and local preview readers | [picker](../frontend/components/share/jam-artifact-picker.tsx), [file preview](../frontend/components/share/jam-file-preview.tsx) |
| Guest preview before publication | [jam-guest-review.tsx](../frontend/components/share/jam-guest-review.tsx) |
| Private draft and confirmation API | [jam_setup.py](../backend/app/routers/jam_setup.py) |
| Development demo and fixture files | [session mock](../frontend/app/design-preview/jam-session/session-mock.tsx), [artifacts](../frontend/public/design-preview/jam-files) |

## Checks for the next change

From `workspace/frontend`:

```sh
npx vitest run lib/jam-exchanges.test.ts lib/jam-api.test.ts lib/jam-agents.test.ts
npx tsc --noEmit --incremental false
```

From `workspace/backend`, with backend test dependencies installed:

```sh
python -m pytest -q tests/test_share_links.py
```

For an integration check, create a draft against a local backend, preview a subset, then confirm. Inspect the resulting thread for exactly the chosen excerpts and edited intro. Reload the setup URL and verify it reopens the same published Jam. Include a filename-only draft in browser testing because the demo supplies file contents directly.
