# -*- coding: utf-8 -*-
"""
Workspace backend configuration.

All settings are loaded from environment variables.
"""

import os


class Config:
    """Application configuration loaded from environment variables."""

    # Database
    DATABASE_URL: str = os.environ.get(
        "DATABASE_URL",
        "postgresql://postgres:dev@localhost:5432/openagents_workspace",
    )

    # Auth mode: "workspace_token" (self-hosted) or "firebase" (hosted)
    AUTH_MODE: str = os.environ.get("AUTH_MODE", "workspace_token")

    # Firebase (used for user login on workspace.openagents.org).
    #
    # Intentionally empty by default. A project id is all _init_firebase() needs
    # to verify tokens (no service account required), so a non-empty default
    # makes every deployment trust identity tokens issued by that project. For a
    # self-hosted instance that means accepting logins from an identity tenant
    # its operator does not control: any holder of an account there can call
    # POST /v1/workspaces/{id}/claim, which takes a bearer and no workspace
    # token, and claim any workspace whose creator_email is unset. The hosted
    # deployment sets this explicitly via the environment.
    FIREBASE_PROJECT_ID: str = os.environ.get("FIREBASE_PROJECT_ID", "")

    # Firebase service account credentials, the whole JSON key file as a
    # single-line string. Optional for login (verifying an ID token needs only
    # FIREBASE_PROJECT_ID plus Google's public certs) but REQUIRED for mobile
    # push: services/fcm_client.py sends through Firebase Cloud Messaging,
    # which is an authenticated API call. Without it, push is silently off.
    FIREBASE_CREDENTIALS_JSON: str = os.environ.get("FIREBASE_CREDENTIALS_JSON", "")

    # Firebase Web API key of the same project — the public key that ships in
    # the web client bundle. Used server-side to exchange the openagents.org
    # login-handoff custom token via the Identity Toolkit REST API on behalf of
    # browsers that cannot reach Google themselves (mainland China).
    FIREBASE_WEB_API_KEY: str = os.environ.get(
        "FIREBASE_WEB_API_KEY", "AIzaSyCXgN-7HfgAQiN0pRKqGi8jMbGGo9e9X34"
    )

    # Workspace-issued login session (HS256 JWT). Minted by POST /v1/auth/session
    # after a server-side custom-token exchange and accepted as an identity
    # bearer alongside Firebase / Apple ID tokens, so a signed-in browser never
    # has to talk to Google. Unset = the endpoint is disabled (503).
    WORKSPACE_SESSION_SECRET: str = os.environ.get("WORKSPACE_SESSION_SECRET", "")
    WORKSPACE_SESSION_TTL_DAYS: int = int(os.environ.get("WORKSPACE_SESSION_TTL_DAYS", "30"))
    # A session can be renewed (POST /v1/auth/session/renew) for this long after
    # the sign-in that started it; past that the user signs in again. Bounds how
    # long a leaked session could be kept alive by renewing it.
    WORKSPACE_SESSION_MAX_AGE_DAYS: int = int(
        os.environ.get("WORKSPACE_SESSION_MAX_AGE_DAYS", "90")
    )

    # Sign in with Apple. Native ("Sign in with Apple" on the iOS app) issues an
    # identity token whose `aud` is the app's bundle id; web/services flows use
    # the Services ID instead. Accept a comma-separated allowlist so both work.
    #
    # Empty by default for the same reason as FIREBASE_PROJECT_ID: a bundle id
    # baked in here is an identity tenant every deployment would trust. Set it
    # in the environment for the deployment that owns that bundle id.
    APPLE_CLIENT_IDS: str = os.environ.get("APPLE_CLIENT_IDS", "")

    # Apple push used to be sent direct to APNs from here (APNS_AUTH_KEY /
    # APNS_KEY_ID / APNS_TEAM_ID / APNS_BUNDLE_ID / APNS_ENVIRONMENT). It now
    # goes through FCM like Android does, so those vars are gone: upload the
    # .p8 key to the Firebase console (Project settings → Cloud Messaging →
    # APNs Authentication Key) instead, and set FIREBASE_CREDENTIALS_JSON here.

    # Identity mode: "standalone" (own agent table) or "shared" (external agent_ids)
    IDENTITY_MODE: str = os.environ.get("IDENTITY_MODE", "standalone")

    # Agent offline timeout in seconds
    AGENT_TIMEOUT_SECONDS: int = int(os.environ.get("AGENT_TIMEOUT_SECONDS", "60"))

    # Reject /v1/leave and /v1/heartbeat calls that lack valid workspace
    # credentials. Off by default for one release (warn-and-accept) so any
    # client that never sent a token keeps working while offenders are logged.
    ENFORCE_AGENT_LIFECYCLE_AUTH: bool = os.environ.get("ENFORCE_AGENT_LIFECYCLE_AUTH", "false").lower() in ("true", "1", "yes")

    # CORS origins (comma-separated)
    CORS_ORIGINS: str = os.environ.get("CORS_ORIGINS", "*")

    # File storage
    FILE_STORAGE_BACKEND: str = os.environ.get("FILE_STORAGE_BACKEND", "local")  # "local" or "s3"
    FILE_STORAGE_PATH: str = os.environ.get("FILE_STORAGE_PATH", "/tmp/openagents_files")
    S3_BUCKET: str = os.environ.get("S3_BUCKET", "")
    S3_REGION: str = os.environ.get("S3_REGION", "us-east-1")
    MAX_FILE_SIZE: int = int(os.environ.get("MAX_FILE_SIZE", str(50 * 1024 * 1024)))  # 50MB

    # Mobile app releases (served by /v1/app/version).
    #
    # The build number is what the app compares — it is the `+N` half of the
    # Flutter version (`1.0.1+25`) and must increase with every release.
    # MIN_BUILD is the forced-update floor: a client below it blocks itself
    # until the user updates, so raise it only for a release older clients
    # genuinely cannot run against. Left at 0, nothing is ever forced.
    # A LATEST_BUILD of 0 means "not configured" and offers no update at all.
    APP_ANDROID_LATEST_VERSION: str = os.environ.get("APP_ANDROID_LATEST_VERSION", "")
    APP_ANDROID_LATEST_BUILD: int = int(os.environ.get("APP_ANDROID_LATEST_BUILD", "0"))
    APP_ANDROID_MIN_BUILD: int = int(os.environ.get("APP_ANDROID_MIN_BUILD", "0"))
    APP_ANDROID_UPDATE_URL: str = os.environ.get("APP_ANDROID_UPDATE_URL", "")
    APP_ANDROID_RELEASE_NOTES: str = os.environ.get("APP_ANDROID_RELEASE_NOTES", "")

    APP_IOS_LATEST_VERSION: str = os.environ.get("APP_IOS_LATEST_VERSION", "")
    APP_IOS_LATEST_BUILD: int = int(os.environ.get("APP_IOS_LATEST_BUILD", "0"))
    APP_IOS_MIN_BUILD: int = int(os.environ.get("APP_IOS_MIN_BUILD", "0"))
    APP_IOS_UPDATE_URL: str = os.environ.get("APP_IOS_UPDATE_URL", "")
    APP_IOS_RELEASE_NOTES: str = os.environ.get("APP_IOS_RELEASE_NOTES", "")

    # LLM Router — uses a small model to decide agent turn-taking in multi-agent threads
    # Provider: "anthropic" (default) or "openai" (any OpenAI-compatible endpoint)
    # Enable only after every approval handler has the scoped-access release.
    THREAD_COLLABORATION_ENABLED: bool = os.environ.get("THREAD_COLLABORATION_ENABLED", "false").lower() in ("true", "1", "yes")
    THREAD_AGENT_ACCESS_ENABLED: bool = os.environ.get("THREAD_AGENT_ACCESS_ENABLED", "false").lower() in ("true", "1", "yes")
    COMPLETION_ROUTING_ENABLED: bool = os.environ.get("COMPLETION_ROUTING_ENABLED", "false").lower() in ("true", "1", "yes")
    COMPLETION_ROUTING_MAX_HANDOFFS: int = max(1, min(20, int(os.environ.get("COMPLETION_ROUTING_MAX_HANDOFFS", "6"))))
    AUTOMATIC_REVIEW_HANDOFF_ENABLED: bool = os.environ.get("AUTOMATIC_REVIEW_HANDOFF_ENABLED", "false").lower() in ("true", "1", "yes")
    ROUTER_LLM_ENABLED: bool = os.environ.get("ROUTER_LLM_ENABLED", "true").lower() in ("true", "1", "yes")
    ROUTER_LLM_PROVIDER: str = os.environ.get("ROUTER_LLM_PROVIDER", "anthropic")  # "anthropic" or "openai"
    ROUTER_LLM_MODEL: str = os.environ.get("ROUTER_LLM_MODEL", "")  # auto-detected from provider if empty
    ROUTER_LLM_API_KEY: str = os.environ.get("ROUTER_LLM_API_KEY", "")  # universal key (checked first)
    ROUTER_LLM_BASE_URL: str = os.environ.get("ROUTER_LLM_BASE_URL", "")  # custom endpoint for openai provider
    # Human-message classification and completion handoffs; other LLM tasks keep ROUTER_LLM_*.
    MESSAGE_ROUTER_MODEL: str = os.environ.get("MESSAGE_ROUTER_MODEL", "")
    MESSAGE_ROUTER_BASE_URL: str = os.environ.get("MESSAGE_ROUTER_BASE_URL", "")
    MESSAGE_ROUTER_API_KEY: str = os.environ.get("MESSAGE_ROUTER_API_KEY", "")
    # Consecutive agent-to-agent chat DMs (with no person messaging either
    # agent) after which further DMs stop waking the recipient. 0 disables.
    AGENT_DM_LOOP_LIMIT: int = int(os.environ.get("AGENT_DM_LOOP_LIMIT", "20"))
    # The dedicated model's no_match (which drops an approval safeguard) is kept only at or above
    # this probability; less confident answers become uncertain and keep the approval.
    MESSAGE_ROUTER_POLICY_MIN_NO_MATCH: float = float(os.environ.get("MESSAGE_ROUTER_POLICY_MIN_NO_MATCH", "0.99"))
    ANTHROPIC_API_KEY: str = os.environ.get("ANTHROPIC_API_KEY", "")  # fallback for anthropic provider

    # Cloud agents
    CLOUD_AGENT_MAX_CONTEXT_MESSAGES: int = int(os.environ.get("CLOUD_AGENT_MAX_CONTEXT_MESSAGES", "100"))
    # Whole-request char budget (system prompt + history + trigger message).
    # Chars are a rough token proxy and the ratio varies by language (CJK text
    # can approach 1 token per char) — the default assumes frontier models
    # with 200K+ windows and leaves output-token headroom; lower it when
    # targeting small custom models.
    CLOUD_AGENT_MAX_CONTEXT_CHARS: int = int(os.environ.get("CLOUD_AGENT_MAX_CONTEXT_CHARS", "60000"))
    CLOUD_AGENT_MAX_DEPTH: int = int(os.environ.get("CLOUD_AGENT_MAX_DEPTH", "3"))

    # Yumi — first-party built-in onboarding assistant (a cloud agent auto-added
    # to every workspace). Its credentials are SERVER-HELD and shared across all
    # workspaces: never persisted per-workspace and never exposed to the frontend.
    # Yumi is only provisioned when enabled AND a key is configured, so
    # self-hosted deployments without a key simply don't get it.
    YUMI_ENABLED: bool = os.environ.get("YUMI_ENABLED", "true").lower() in ("true", "1", "yes")
    YUMI_API_KEY: str = os.environ.get("YUMI_API_KEY", "")
    YUMI_BASE_URL: str = os.environ.get("YUMI_BASE_URL", "https://api-gateway.openagents.org/v1")
    # deepseek-v4.1-flash (2026-09-22): passes every manager/coordination
    # probe with the most polished replies; ~2x slower per tool loop than
    # minimax-m2.5 (14.7s vs 6.1s avg, mostly answer length) and ~33% pricier.
    # Previous: minimax-m2.5 (fastest reliable tool-looper, 2026-08-27 screen).
    YUMI_MODEL: str = os.environ.get("YUMI_MODEL", "deepseek-v4.1-flash")
    # Safety cap on the tool-calling loop per user message.
    YUMI_MAX_TOOL_ITERATIONS: int = int(os.environ.get("YUMI_MAX_TOOL_ITERATIONS", "6"))
    # Output cap per LLM turn. The prompt asks for short replies; this bounds
    # the answer turn (which dominates latency) for verbose models.
    YUMI_MAX_TOKENS: int = int(os.environ.get("YUMI_MAX_TOKENS", "800"))
    # Reasoning models (e.g. DeepSeek-V4.1-Flash-1017) count hidden thinking
    # against max_tokens; with thinking on, the 800-token cap left some
    # replies empty or cut off (2026-12-04). "off" asks the provider to skip
    # thinking; a provider that rejects the parameter is retried without it.
    YUMI_THINKING: str = os.environ.get("YUMI_THINKING", "off").strip().lower()

    # Acenta hosted agents ("Cloud" tab). Disabled unless both are set; the
    # secret authenticates this server to Acenta's integration API.
    ACENTA_API_URL: str = os.environ.get("ACENTA_API_URL", "")
    ACENTA_INTEGRATION_SECRET: str = os.environ.get("ACENTA_INTEGRATION_SECRET", "")

    # Google OAuth (for "Sign in with Google" Gemini integration)
    GOOGLE_OAUTH_CLIENT_ID: str = os.environ.get("GOOGLE_OAUTH_CLIENT_ID", "")
    GOOGLE_OAUTH_CLIENT_SECRET: str = os.environ.get("GOOGLE_OAUTH_CLIENT_SECRET", "")
    GOOGLE_OAUTH_REDIRECT_URI: str = os.environ.get(
        "GOOGLE_OAUTH_REDIRECT_URI",
        "https://workspace-endpoint.openagents.org/v1/cloud-agents/google/callback",
    )

    # Invitations & transactional email. Invite links point at the workspace
    # frontend; email delivery goes through Resend when a key is configured
    # (otherwise invites are created but the email step is skipped).
    FRONTEND_BASE_URL: str = os.environ.get("FRONTEND_BASE_URL", "https://workspace.openagents.org")
    RESEND_API_KEY: str = os.environ.get("RESEND_API_KEY", "")
    EMAIL_FROM: str = os.environ.get("EMAIL_FROM", "OpenAgents <noreply@openagents.org>")
    INVITE_TTL_DAYS: int = int(os.environ.get("INVITE_TTL_DAYS", "7"))

    # Server-side product analytics (PostHog). Authoritative funnel
    # checkpoints keyed by account email — see app/services/analytics.py.
    # Explicit opt-in: local checkouts, tests and self-hosted instances must
    # never send synthetic activity into the hosted production project.
    POSTHOG_API_KEY: str = os.environ.get("POSTHOG_API_KEY", "")
    POSTHOG_HOST: str = os.environ.get("POSTHOG_HOST", "https://us.i.posthog.com")
    ANALYTICS_ENABLED: bool = os.environ.get("ANALYTICS_ENABLED", "false").lower() in ("1", "true")

    # Chat-platform integrations (Slack / Telegram bridges). The public base
    # URL is what external platforms call back to — Telegram setWebhook and
    # the Slack Events API URL both derive from it.
    PUBLIC_API_BASE: str = os.environ.get(
        "PUBLIC_API_BASE", "https://workspace-endpoint.openagents.org"
    )
    # The separate domain shared web pages and web projects render on (e.g.
    # "oa-share.page"), pointed at this API. A page rendered on the product's
    # own domain could pass for an OpenAgents sign-in form, so public links
    # render HTML only from this host; unset, they show its source instead.
    SHARE_CONTENT_HOST: str = os.environ.get("SHARE_CONTENT_HOST", "").strip().lower()
    # Short host for OpenAgents Jam links (e.g. "jam.openagents.org"), pointed
    # at this API: guest links become https://<host>/<token>, the owner link
    # https://<host>/own/<slug>?token=…, and https://<host>/ is what an agent
    # reads to start a jam. Unset: links stay on FRONTEND_BASE_URL/jam/….
    JAM_HOST: str = os.environ.get("JAM_HOST", "").strip().lower()
    # A cloud copy may use the jam's shared browser while it answers (hosted;
    # services/jam_cloud/browser_tools). The provider's sandbox has to pass the tool server on.
    # A provider that doesn't know the field ignores it. JAM_COPY_BROWSER=false switches it off.
    JAM_COPY_BROWSER: bool = os.environ.get("JAM_COPY_BROWSER", "true").lower() in ("true", "1", "yes")
    # Safety checks before a jam is created or published (hosted; services/jam_safety).
    # The guardrail is our own prompt on an OpenAI-compatible endpoint; unset, it uses ROUTER_LLM_*.
    JAM_GUARDRAIL_BASE_URL: str = os.environ.get("JAM_GUARDRAIL_BASE_URL", "").strip()
    JAM_GUARDRAIL_API_KEY: str = os.environ.get("JAM_GUARDRAIL_API_KEY", "").strip()
    JAM_GUARDRAIL_MODEL: str = os.environ.get("JAM_GUARDRAIL_MODEL", "").strip()
    # Extra request fields for that endpoint, as JSON (e.g. to switch a model's thinking off).
    JAM_GUARDRAIL_EXTRA_BODY: str = os.environ.get("JAM_GUARDRAIL_EXTRA_BODY", "").strip()
    # A jam's notes in the reader's language (hosted; services/jam_translate): an OpenAI-compatible
    # endpoint for the translation. Unset, it uses the guardrail's endpoint above; with neither,
    # notes are shown as written. JAM_TRANSLATE=false switches it off.
    JAM_TRANSLATE: bool = os.environ.get("JAM_TRANSLATE", "true").lower() in ("true", "1", "yes")
    JAM_TRANSLATE_BASE_URL: str = os.environ.get("JAM_TRANSLATE_BASE_URL", "").strip()
    JAM_TRANSLATE_API_KEY: str = os.environ.get("JAM_TRANSLATE_API_KEY", "").strip()
    JAM_TRANSLATE_MODEL: str = os.environ.get("JAM_TRANSLATE_MODEL", "").strip()
    JAM_TRANSLATE_EXTRA_BODY: str = os.environ.get("JAM_TRANSLATE_EXTRA_BODY", "").strip()
    # Google Cloud Sensitive Data Protection: an API key allowed to call the DLP API, and the
    # project it belongs to. Unset: that check shows "not set up" and blocks nothing.
    JAM_GOOGLE_DLP_API_KEY: str = os.environ.get("JAM_GOOGLE_DLP_API_KEY", "").strip()
    JAM_GOOGLE_DLP_PROJECT: str = os.environ.get("JAM_GOOGLE_DLP_PROJECT", "").strip()
    # Who reviews reports of published jams (hosted): sign-in emails, comma-separated.
    # They see the reports page (/jams/reports) and can unpublish a reported jam. Unset: nobody.
    JAM_TEAM_EMAILS: str = os.environ.get("JAM_TEAM_EMAILS", "").strip().lower()
    # Whose Jam activity is ours and not usage (hosted analytics): the team above, plus these.
    # Comma-separated: an email (its +aliases too) or a whole domain as "@domain". Their events
    # are still sent, marked team, and dashboards leave them out. A browser or network one of
    # them signed in from is remembered, so what they do there signed out is marked as well.
    JAM_ANALYTICS_EXCLUDE: str = os.environ.get("JAM_ANALYTICS_EXCLUDE", "").strip().lower()
    # Network addresses that are always ours (test machines), comma-separated.
    JAM_ANALYTICS_EXCLUDE_ADDRESSES: str = os.environ.get("JAM_ANALYTICS_EXCLUDE_ADDRESSES", "").strip()
    # Where a person who opens the Jam host in a browser lands, and the "about"
    # link in its llms.txt (e.g. "https://openagents.org/jam"). Unset: this
    # server's own web app (FRONTEND_BASE_URL). Agents still get the instructions.
    JAM_LANDING_URL: str = os.environ.get("JAM_LANDING_URL", "").strip()
    # Public origin of the agent hub: the MCP endpoint, its OAuth server and
    # the hub REST docs. A proxied CNAME to the same backend, so ChatGPT and
    # Claude see a stable, product-named URL (https://mcp.openagents.org/mcp).
    HUB_PUBLIC_BASE: str = os.environ.get("HUB_PUBLIC_BASE", "https://mcp.openagents.org")

    # ── Jam cloud copies (hosted) ──
    # A jam's agent can be a copy that runs at a cloud provider (Acenta) from an
    # approved pack. Packs and each jam's saved files live in this S3-compatible
    # bucket; only this server holds its key and hands the provider signed links.
    JAM_COPIES_ENABLED: bool = os.environ.get("JAM_COPIES_ENABLED", "").lower() in ("1", "true", "yes")
    JAM_SPACES_BUCKET: str = os.environ.get("JAM_SPACES_BUCKET", "")
    JAM_SPACES_REGION: str = os.environ.get("JAM_SPACES_REGION", "")
    JAM_SPACES_ENDPOINT: str = os.environ.get("JAM_SPACES_ENDPOINT", "")
    JAM_SPACES_KEY: str = os.environ.get("JAM_SPACES_KEY", "")
    JAM_SPACES_SECRET: str = os.environ.get("JAM_SPACES_SECRET", "")
    JAM_RUN_MAX_MICROS: int = int(os.environ.get("JAM_RUN_MAX_MICROS", "500000"))       # most one request may cost ($0.50)
    JAM_RUN_TIMEOUT_SECONDS: int = int(os.environ.get("JAM_RUN_TIMEOUT_SECONDS", "600"))
    JAM_PAGE_DAYS: int = int(os.environ.get("JAM_PAGE_DAYS", "7"))   # a page nobody signed in to keep is closed after this many days (0: never)
    # Free questions: OpenAgents pays for a few answers of a cloud copy to someone with no account.
    # JAM_FREE_QUESTIONS is for the owner of a jam nobody signed in to yet (made, or forked, without an
    # account), asking from its owner link. JAM_GUEST_FREE_QUESTIONS is for a guest in someone else's
    # jam, and for a visitor's private copy of a published jam: three, then the guest signs in to keep
    # asking (0: a guest signs in first). The jam and day limits bound what one jam can cost.
    JAM_FREE_QUESTIONS: int = int(os.environ.get("JAM_FREE_QUESTIONS", "20"))                     # per unclaimed jam, its owner
    JAM_GUEST_FREE_QUESTIONS: int = int(os.environ.get("JAM_GUEST_FREE_QUESTIONS", "3"))          # per guest, per jam
    # An account's first questions to cloud copies, in any jam, are free too: before its own credits are touched, and
    # without waiting for the email to be verified. 0 switches that off.
    JAM_ACCOUNT_FREE_QUESTIONS: int = int(os.environ.get("JAM_ACCOUNT_FREE_QUESTIONS", "20"))     # per account, all jams together
    JAM_FREE_QUESTIONS_PER_JAM_DAY: int = int(os.environ.get("JAM_FREE_QUESTIONS_PER_JAM_DAY", "200"))
    JAM_FREE_QUESTIONS_PER_DAY: int = int(os.environ.get("JAM_FREE_QUESTIONS_PER_DAY", "3000"))   # all jams together
    JAM_FREE_RUN_MAX_MICROS: int = int(os.environ.get("JAM_FREE_RUN_MAX_MICROS", "50000"))       # most one free answer may cost ($0.05, also the provider's limit for runs it bills to us)
    # A published jam forked without an account, to ask its agent the free questions in a private copy: so many a day.
    # 0 (the default) switches that off: forking needs an account.
    JAM_GUEST_FORKS_PER_DAY: int = int(os.environ.get("JAM_GUEST_FORKS_PER_DAY", "300"))        # all jams together
    JAM_RUN_LINGER_SECONDS: int = int(os.environ.get("JAM_RUN_LINGER_SECONDS", "300"))
    JAM_PACK_MAX_BYTES: int = int(os.environ.get("JAM_PACK_MAX_BYTES", str(50 * 1024 * 1024)))
    JAM_WORKSPACE_MAX_BYTES: int = int(os.environ.get("JAM_WORKSPACE_MAX_BYTES", str(200 * 1024 * 1024)))
    # The official "OpenAgents" Slack app (one-click Add to Slack). All three
    # come from the app's Basic Information page; when unset, the UI falls
    # back to the bring-your-own-app flow (docs/slack-app-setup.md).
    SLACK_CLIENT_ID: str = os.environ.get("SLACK_CLIENT_ID", "")
    SLACK_CLIENT_SECRET: str = os.environ.get("SLACK_CLIENT_SECRET", "")
    SLACK_SIGNING_SECRET: str = os.environ.get("SLACK_SIGNING_SECRET", "")

    # API credits campaign — grants free model-gateway credits as users hit
    # onboarding milestones (see app/services/campaign.py). DISABLED by
    # default: self-hosted deployments have no gateway master key and should
    # never see the campaign UI. The official deployment enables it via env.
    CAMPAIGN_ENABLED: bool = os.environ.get("CAMPAIGN_ENABLED", "false").lower() in ("true", "1", "yes")
    CAMPAIGN_GATEWAY_URL: str = os.environ.get("CAMPAIGN_GATEWAY_URL", "https://api-gateway.openagents.org")
    CAMPAIGN_GATEWAY_MASTER_KEY: str = os.environ.get("CAMPAIGN_GATEWAY_MASTER_KEY", "")
    CAMPAIGN_TOTAL_CAP_USD: float = float(os.environ.get("CAMPAIGN_TOTAL_CAP_USD", "100"))
    CAMPAIGN_DAILY_GRANT_USD: float = float(os.environ.get("CAMPAIGN_DAILY_GRANT_USD", "10"))
    # Anti-farming (2026-09-20 incident: 700 bot accounts on a catch-all domain
    # scripted the ladder for $23k of limits). Credits require a verified email
    # (Google/Apple sign-in counts; email/password users confirm the welcome
    # link), and blocked/disposable domains never get a key or a grant.
    # Unverified users still receive the signup credit ($5) and their key the
    # moment they sign up; every further reward needs a verified address
    # (decision 2026-09-20). Expressed as a ladder-total allowance so a future
    # signup amount needs no code change. 0 = nothing before verification.
    CAMPAIGN_UNVERIFIED_ALLOWANCE_USD: float = float(os.environ.get("CAMPAIGN_UNVERIFIED_ALLOWANCE_USD", "5"))
    CAMPAIGN_REQUIRE_VERIFIED_EMAIL: bool = os.environ.get("CAMPAIGN_REQUIRE_VERIFIED_EMAIL", "true").lower() in ("true", "1", "yes")
    # openagents.org account API (openagents-web backend) — consulted once per
    # unverified user's status fetch to learn whether the address was confirmed
    # there (covers sessions established before the handoff carried the claim).
    ACCOUNT_API_URL: str = os.environ.get("ACCOUNT_API_URL", "https://endpoint.openagents.org")
    CAMPAIGN_BLOCKED_EMAIL_DOMAINS: str = os.environ.get("CAMPAIGN_BLOCKED_EMAIL_DOMAINS", "000-webmail.myhome-server.de,myhome-server.de,temp-mail-free.dedyn.io")
    # Only addresses at these common mailbox providers earn credits (decision
    # 2026-10-08): every farm since 09-18 used catch-all domains on email
    # sign-up, solving the captcha and rotating proxies past the per-IP cap.
    # Exact domain match. Other domains can sign up and use the product but
    # get no key and no grants. Empty string turns the restriction off.
    CAMPAIGN_ALLOWED_EMAIL_DOMAINS: str = os.environ.get(
        "CAMPAIGN_ALLOWED_EMAIL_DOMAINS",
        "gmail.com,googlemail.com,"
        "qq.com,vip.qq.com,foxmail.com,163.com,vip.163.com,126.com,yeah.net,"
        "sina.com,sina.cn,aliyun.com,139.com,"
        "outlook.com,hotmail.com,live.com,msn.com,"
        "icloud.com,me.com,mac.com,privaterelay.appleid.com,"
        "yahoo.com,aol.com,proton.me,protonmail.com,pm.me,"
        "naver.com,mail.ru,yandex.ru,yandex.com,gmx.de,gmx.com,web.de",
    )

    # Pilot User Program admin console (internal.openagents.org/pages/pilot-console).
    # Endpoints under /v1/admin/pilot are enabled ONLY when PILOT_ADMIN_SECRET is
    # set; every call must present it in X-Admin-Secret. Amount is fixed
    # server-side (never client-supplied). Eligibility = a launcher/CLI agent
    # connected in an owned workspace + one real conversation with it (a human
    # message and a qualifying agent reply). PILOT_MIN_ACTIVE_DAYS optionally
    # adds a distinct-active-days requirement within PILOT_WINDOW_DAYS.
    PILOT_ADMIN_SECRET: str = os.environ.get("PILOT_ADMIN_SECRET", "")
    PILOT_GRANT_USD: float = float(os.environ.get("PILOT_GRANT_USD", "300"))
    # 0 = no day requirement (decision 2026-09-15: one real conversation is enough).
    # >0 re-enables the "N distinct active UTC days in the window" rule.
    PILOT_MIN_ACTIVE_DAYS: int = int(os.environ.get("PILOT_MIN_ACTIVE_DAYS", "0"))
    PILOT_WINDOW_DAYS: int = int(os.environ.get("PILOT_WINDOW_DAYS", "30"))
    # Blast-radius cap for the grant endpoint (per process, sliding hour).
    PILOT_MAX_GRANTS_PER_HOUR: int = int(os.environ.get("PILOT_MAX_GRANTS_PER_HOUR", "30"))

    # "Connect a computer" reminder emails 24h/72h after a workspace is created
    # without a device (app/services/onboarding_reminders.py). Off by default:
    # owners found them noisy (2026-11-09). Set to true to send them again.
    ONBOARDING_REMINDERS_ENABLED: bool = os.environ.get("ONBOARDING_REMINDERS_ENABLED", "false").lower() in ("true", "1", "yes")

    # In-app feedback forwarding. Feedback rows always land in the DB; when
    # this is set they are also emailed (via Resend) to the team.
    FEEDBACK_EMAIL_TO: str = os.environ.get("FEEDBACK_EMAIL_TO", "")

    # Server
    HOST: str = os.environ.get("HOST", "0.0.0.0")
    PORT: int = int(os.environ.get("PORT", "8000"))


config = Config()
