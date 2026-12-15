# Product analytics collection

The hosted PostHog project is shared by Workspace, the website and Launcher.
Keep explicit acquisition, onboarding and human activity events; do not use it
as a backend event-stream mirror or a test-run log.

## Backend

Collection is off by default. The hosted production backend must explicitly set
both `ANALYTICS_ENABLED=true` and `POSTHOG_API_KEY` in its root-only environment
file. Its existing key must remain the same during this configuration change.
Local development, CI, rehearsal and isolated preview must not inherit these
production settings. Reserved example/test/invalid domains are always excluded.
The test suite continues to disable analytics even when a developer configures a
key locally. Tests of delivery use a fake key and mocked HTTP only.

## Workspace web

The snippet requires an explicit key, `VERCEL_ENV=production`, the production
Workspace hostname, and a non-WebDriver browser. Preview and local builds do not
load the SDK. Explicit product events and SPA pageviews are kept. Automatic
click/form events, pageleave, rage/dead clicks, web vitals and console capture are
disabled. Emit `workspace_opened` once after a successful load; configuring API
credentials must not emit another copy.

## Launcher

Development, tests and WebDriver do not initialize analytics. Packaged builds
keep explicit product events and screen pageviews; autocapture, pageleave,
performance events and replay are disabled. Installed older versions receive the
project-wide capture restrictions when they refresh remote configuration; the
code settings apply after a Launcher release.

## Project settings applied October 28, 2026

- Web replay sampling: 10%, previously 100%.
- Minimum replay duration: 10 seconds, previously no minimum.
- Replay URL exclusions: localhost/loopback, Vercel previews, the isolated
  workspace preview hostname, and desktop file URLs.
- Web autocapture and web-vitals autocapture: off.
- Existing billing caps and historical data are preserved.

The billing window September 28–October 28 showed roughly 1.02 million events
across the organization and 14,676 recordings in the shared OpenAgents project.
A raw event investigation found over 475,000 workspace creation events with
reserved fixture email domains. Such events are synthetic; filtering them only
in an insight does not stop ingestion. A recent 100-recording metadata sample
included 8 development/preview/desktop recordings and 16 with no clicks or keys;
this is a recent sample, not a random estimate for the entire month.

After rollout, compare the ingestion counts by event, SDK source and hostname.
Useful customer funnel events must remain; a drop in synthetic creation events
is expected. Sampling reduces future replay counts, not already accrued usage.

## OpenAgents Jam (server-side only)

Jam pages load no analytics script and send nothing from the browser: their
addresses carry credentials and they show things not shared yet (see
`frontend/lib/posthog-config.ts`). What a funnel needs is emitted by the backend
from the requests those pages and agents make: `app/services/jam_analytics.py`.

### Who an event belongs to

- A signed-in person: their account email (the same key as everywhere else).
- Anyone else: `jv_<hash>`, a keyed hash of the request's address and browser.
  It names a browser on a network, not a person: two people behind one office
  address with the same browser count as one, and one person on a phone and a
  laptop counts as two. When that browser signs in, a `$identify` joins what it
  did before to the account.
- Things no person did (an agent read the instructions, made a draft, answered)
  are sent without a person profile and never count as an active user.

### Properties on every event

`product: "jam"`, `role` (owner, guest, agent), `active` (the person did it
themselves), `jam_id` (the jam workspace's slug), `jam_flow` (one id from the
agent's draft through the jam's life), `hosting` (as created), `claimed`,
`published`, `signed_in`, `client` (browser or agent), `team` (true for
`JAM_TEAM_EMAILS`). Never sent: titles, names, message text, file names, link
tokens, addresses. The invented `seed-*@openagents.org` profiles are skipped.

### Events

| Event | When | Person |
|---|---|---|
| `jam_instructions_read` | the start instructions or the skill were fetched: `doc` is `start` (the `skill.md` address in "Start a jam with …"), `skill` (the installable skill) or `instructions`; `reader` is the kind of program that asked (`claude`, `openai`, `gemini`, `cursor`, `command_line`, `python`, `node`, `go`, `crawler`, `browser`, `other`, `unnamed`). Once per reader per 10 minutes | none |
| `jam_draft_created` | an agent prepared a draft and got the setup link | none |
| `jam_setup_opened` | the person opened the setup page | owner |
| `jam_created` | the jam exists (`via`, `hosting`, `topics`, `files`, `access`) | owner |
| `jam_agent_connect_started` | the pairing sentence was pasted into an agent | none |
| `jam_agent_ready` | the agent can answer for the first time (live agent connected, or cloud copy passed its check) | owner, not active |
| `jam_owner_opened` | the owner opened the owner page (once per 30 minutes) | owner |
| `jam_link_copied` | the guest link was copied (reported by the page) | owner or guest |
| `jam_viewed` | the guest page was opened in a browser (once per 30 minutes) | guest (owner when it is them) |
| `jam_guest_joined` | a guest gave a name or signed in to post | guest |
| `jam_guest_arrived` | the same moment, for the jam's owner | owner, not active |
| `jam_message_posted` | a person posted (`role`, `to_agent`, `held`) | owner or guest |
| `jam_guest_message_received` | a guest posted, for the jam's owner | owner, not active |
| `jam_agent_replied` | the jam's agent answered in the conversation | none |
| `jam_claimed` | the owner signed in and kept the jam | owner |
| `jam_published` / `jam_unpublished` | the jam was made public or taken back | owner |
| `jam_forked` / `jam_was_forked` | a guest forked it (`kind`); the same for its owner | guest / owner, not active |
| `jam_liked` | a signed-in person liked a published jam | guest |
| `jam_owner_action` | `action`: `details_edited`, `agent_moved`, `deleted` | owner |
| `jam_addition_opened` | the page for adding to an existing jam was opened | owner |

### Insights to build from them

- **DAU / WAU / MAU:** unique users who did one of three things that day /
  week / month: created a jam (`jam_created`), posted a message
  (`jam_message_posted`), or forked someone's agent (`jam_forked`). Leave out
  events sent without a person. Registered users are those with
  `signed_in = true`. Filter `team` is not set to leave the team out. (The
  `active` property is a wider notion that also counts opening and viewing;
  it is not the DAU.)
- **Start funnel (counts per stage, not per person):** landing page views
  (`$pageview` on `/jam`, from the website) → start line copied
  (`cta_clicked` with `cta = jam_copy`) → `jam_instructions_read` with
  `doc = start` → `jam_draft_created` → `jam_created`. The website visitor,
  the agent that reads the file and the person who creates the jam cannot be
  matched to each other, so each stage is its own count.
- **Creation funnel (per jam):** `jam_draft_created` → `jam_setup_opened` →
  `jam_created` → `jam_agent_ready`, aggregated by `properties.jam_flow`
  (the first step has no person, so count flows, not users).
- **Sharing funnel (per owner or per jam):** `jam_created` → `jam_link_copied`
  → `jam_guest_arrived` → `jam_guest_message_received`.
- **Guest funnel (per person):** `jam_viewed` (role guest) → `jam_guest_joined`
  → `jam_message_posted`.
- **Health:** `jam_agent_replied` against `jam_message_posted` with
  `to_agent = true`; `jam_created` by `hosting`; `jam_claimed` and
  `jam_published` as a share of `jam_created`.

### Our own activity

Events from the team and from test accounts are still sent, marked
`team: true`, and every dashboard leaves them out. A person event also sets
the person property `$internal_or_test_user`, which PostHog's "internal and
test users" filter reads. Ours means:

- an account in `JAM_TEAM_EMAILS` or `JAM_ANALYTICS_EXCLUDE` (an email, its
  `+aliases`, or a whole domain written `@domain`);
- a browser (90 days) or network (7 days) such an account signed in from, so
  what is done there signed out, and what an agent fetches from there, is
  marked too;
- a network address in `JAM_ANALYTICS_EXCLUDE_ADDRESSES` (test machines);
- for events without a person (an agent's answers), a jam made by one of ours.

A real guest in one of our jams still counts. The network rule also marks
other people on the same network for those 7 days.

### Limits

- The 30-minute "once" for opens and views is decided in the shared cache; if
  the cache is down, each backend process counts a visit once. Count unique users
  or unique `jam_id`, not raw event totals, for opens and views.
- Jams created before this was released carry no creator note: their
  owner-side events (`jam_agent_ready`, `jam_guest_arrived`, …) are sent only
  once the jam is claimed.
- `hosting` is what the jam was created with; a later move is `jam_owner_action`.
- The landing page (openagents.org/jam) is measured by the website's own
  PostHog snippet under a browser id this server never sees, so "landing page
  → draft" cannot be joined per person.
