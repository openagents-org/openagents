'use strict';

/**
 * MCP (Model Context Protocol) server for OpenAgents workspace tools.
 *
 * Implements JSON-RPC 2.0 over stdio, exposing workspace operations
 * (history, files, browser, agents) as MCP tools that Claude Code can use.
 *
 * Usage:
 *   openagents mcp-server --workspace-id <id> --channel-name <ch> --agent-name <name>
 *
 * The workspace token is read from the OA_WORKSPACE_TOKEN env var.
 */

const fs = require('fs');
const readline = require('readline');
const { execSync, spawn: spawnChild } = require('child_process');
const net = require('net');
const { WorkspaceClient } = require('./workspace-client');

// Active tunnels: port → { proc, url }
const _activeTunnels = {};

// ── Tool definitions ────────────────────────────────────────────────────────

const v11 = require('./tools-v11');

function buildToolDefs(disabledModules) {
  const tools = [
    // -- Workspace core (always enabled) --
    {
      name: 'workspace_get_history',
      description: 'Read recent messages in a workspace channel. Defaults to the current channel; pass channel to query another.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Number of messages to return (default 20)', default: 20 },
          channel: { type: 'string', description: 'Channel name (e.g. "channel-9bcd8e66"); omit to use the current channel.' },
        },
      },
    },
    {
      name: 'workspace_get_agents',
      description: 'List all agents connected to the workspace with their status.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'workspace_status',
      description: 'Post a short status update visible to workspace viewers (e.g. "analyzing code...").',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Short status description' },
        },
        required: ['status'],
      },
    },
  ];

  // -- Files module --
  if (!disabledModules.has('files')) {
    tools.push(
      {
        name: 'workspace_list_files',
        description: 'List files shared in the workspace.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workspace_read_file',
        description: 'Read a shared file by its ID. Returns text content or base64 for binary.',
        inputSchema: {
          type: 'object',
          properties: {
            file_id: { type: 'string', description: 'File ID to read' },
          },
          required: ['file_id'],
        },
      },
      {
        name: 'workspace_publish_project',
        description: 'Publish a static web project as one previewable artifact. Include its HTML, images, CSS, JavaScript and data using relative paths. No servers or dependencies are installed. Exclude secrets and hidden files. Reuse project_id and expected_revision to update while keeping its link and pins.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' }, entrypoint: { type: 'string', description: 'Relative HTML entry page, usually index.html' },
            project_id: { type: 'string' }, expected_revision: { type: 'string', description: 'Revision returned by the last publish or preview' },
            files: { type: 'array', maxItems: 500, items: { type: 'object', properties: {
              path: { type: 'string' }, content: { type: 'string', description: 'UTF-8 text, or use content_base64 for binary files' },
              content_base64: { type: 'string' },
            }, required: ['path'] } },
          }, required: ['title', 'files'],
        },
      },
      {
        name: 'workspace_share_live_preview',
        description: 'Show a running web server (dev server, app with a backend) in the workspace preview panel at full size, instead of opening a browser tab. The url must be https: expose a local server first, e.g. cloudflared tunnel --url http://localhost:3000. Pass preview_id to point an existing preview at a new address (a restarted tunnel) while keeping its link and pins. Static sites: use workspace_publish_project instead.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'https address of the running site' },
            title: { type: 'string' },
            preview_id: { type: 'string', description: 'Existing live preview to update' },
          }, required: ['url'],
        },
      },
      {
        name: 'workspace_write_file',
        description: 'Write/upload a file to shared workspace storage.',
        inputSchema: {
          type: 'object',
          properties: {
            filename: { type: 'string', description: 'Filename (e.g. "report.md")' },
            content: { type: 'string', description: 'File content (text or base64 for binary)' },
            content_type: { type: 'string', description: 'MIME type (auto-detected from filename if omitted)' },
          },
          required: ['filename', 'content'],
        },
      },
      {
        name: 'workspace_delete_file',
        description: 'Delete a shared file by its ID.',
        inputSchema: {
          type: 'object',
          properties: {
            file_id: { type: 'string', description: 'File ID to delete' },
          },
          required: ['file_id'],
        },
      },
    );
  }

  // -- Search module --
  if (!disabledModules.has('search')) {
    tools.push(
      {
        name: 'workspace_image_search',
        description:
          'Search the web for images. Returns image URLs you can show in chat directly by embedding ' +
          'markdown — ![title](image_url) — in your reply, or persist with workspace_image_save.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Image search query' },
            count: { type: 'number', description: 'Number of results (default 10, max 20)' },
          },
          required: ['query'],
        },
      },
      {
        name: 'workspace_image_save',
        description:
          'Download an image (or any file) URL into workspace storage. By default it is also posted ' +
          'into the current channel as an inline image attachment (set post_to_channel=false to only save).',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Direct image/file URL (e.g. image_url from workspace_image_search)' },
            filename: { type: 'string', description: 'Filename to store as (derived from URL if omitted)' },
            caption: { type: 'string', description: 'Message text to accompany the posted image' },
            post_to_channel: { type: 'boolean', description: 'Post into the chat as an attachment (default true)' },
          },
          required: ['url'],
        },
      },
    );
  }

  // -- Browser module --
  if (!disabledModules.has('browser')) {
    tools.push(
      {
        name: 'workspace_fetch_url',
        description:
          'Read a web page as text WITHOUT opening a shared browser tab. Preferred way to read any URL: ' +
          'tries a fast static fetch first, and automatically renders JavaScript-heavy pages (Notion, SPAs) ' +
          'using BrowserFabric. Only open a shared browser tab (workspace_browser_open) when you ' +
          'need to interact with the page (click/type/login) or the result says AUTH_REQUIRED.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL to fetch (http/https)' },
            mode: {
              type: 'string',
              enum: ['auto', 'static', 'render'],
              description: 'auto (default): static first, browser render if needed. static: never use a browser. render: force browser rendering.',
            },
            max_chars: { type: 'number', description: 'Max characters of content to return (default 20000)' },
          },
          required: ['url'],
        },
      },
      {
        name: 'workspace_browser_open',
        description:
          'Open a new saved shared browser tab. Reuse existing tabs first. Use context_name to reuse a saved browser context ' +
          '(preserves cookies/login sessions). List contexts with workspace_browser_list_contexts.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL to open (default: about:blank)' },
            context_name: { type: 'string', description: 'Name of a persistent browser context (e.g. "Hackernews"). Preserves login cookies across sessions.' },
          },
        },
      },
      {
        name: 'workspace_browser_navigate',
        description: 'Navigate a browser tab to a URL.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
            url: { type: 'string', description: 'URL to navigate to' },
          },
          required: ['tab_id', 'url'],
        },
      },
      {
        name: 'workspace_browser_click',
        description: 'Click an element in a browser tab by CSS selector.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
            selector: { type: 'string', description: 'CSS selector of element to click' },
          },
          required: ['tab_id', 'selector'],
        },
      },
      {
        name: 'workspace_browser_type',
        description: 'Type text into an element in a browser tab.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
            selector: { type: 'string', description: 'CSS selector of input element' },
            text: { type: 'string', description: 'Text to type' },
          },
          required: ['tab_id', 'selector', 'text'],
        },
      },
      {
        name: 'workspace_browser_upload',
        description: 'Upload a file or image into a page\'s file input (no file dialog needed). Open the site\'s upload UI first (e.g. Medium "+" → Image) so the input exists. Give a local file path, or a workspace file_id. Max 5 files / 10 MiB. The site may upload immediately; check the page afterwards.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
            path: { type: 'string', description: 'Path of a local file on this machine to upload' },
            file_id: { type: 'string', description: 'ID of a workspace shared file to upload (alternative to path)' },
            selector: { type: 'string', description: 'CSS selector of the file input (default input[type=file])' },
            frame_selector: { type: 'string', description: 'Optional CSS selector of an iframe containing the input' },
          },
          required: ['tab_id'],
        },
      },
      {
        name: 'workspace_browser_screenshot',
        description: 'Take a screenshot of a browser tab. Returns a base64 PNG image.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
          },
          required: ['tab_id'],
        },
      },
      {
        name: 'workspace_browser_snapshot',
        description: 'Get the accessibility tree (DOM structure) of a browser tab as text.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID' },
          },
          required: ['tab_id'],
        },
      },
      {
        name: 'workspace_browser_list_tabs',
        description: 'List all open shared browser tabs.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workspace_browser_close',
        description: 'Close a shared browser tab only when the user requests it. Do not close after finishing a task; saved tabs are reusable.',
        inputSchema: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Tab ID to close' },
          },
          required: ['tab_id'],
        },
      },
      {
        name: 'workspace_browser_list_contexts',
        description: 'List available persistent browser contexts (saved login sessions).',
        inputSchema: { type: 'object', properties: {} },
      },
    );
  }

  // -- Tunnel module --
  if (!disabledModules.has('tunnel')) {
    tools.push(
      {
        name: 'tunnel_expose',
        description:
          'Expose a local port as a public URL via Cloudflare tunnel. ' +
          'Use this to let workspace users preview a local dev server ' +
          '(e.g. React, Next.js, Flask on localhost). Returns the public URL.',
        inputSchema: {
          type: 'object',
          properties: {
            port: { type: 'integer', description: 'Local port to expose (e.g. 3000)' },
          },
          required: ['port'],
        },
      },
      {
        name: 'tunnel_close',
        description: 'Close a tunnel that was previously opened with tunnel_expose.',
        inputSchema: {
          type: 'object',
          properties: {
            port: { type: 'integer', description: 'Port of the tunnel to close' },
          },
          required: ['port'],
        },
      },
      {
        name: 'tunnel_list',
        description: 'List all active tunnels.',
        inputSchema: { type: 'object', properties: {} },
      },
    );
  }

  // -- Todos --
  if (!disabledModules.has('todos')) {
    tools.push(
      {
        name: 'workspace_put_todos',
        description: 'Update your to-do list. Replaces the entire list each time (send full list with current statuses). Channel is auto-resolved.',
        inputSchema: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: 'Task description' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Task status' },
                  assignee: { type: 'string', description: 'Agent name to assign to (defaults to self)' },
                },
                required: ['content', 'status'],
              },
              description: 'Full to-do list with current statuses',
            },
          },
          required: ['todos'],
        },
      },
      {
        name: 'workspace_get_todos',
        description: 'Get to-do items for the current channel. Use all=true to see all agents\' todos.',
        inputSchema: {
          type: 'object',
          properties: {
            agent: { type: 'string', description: 'Filter by agent name' },
            all: { type: 'boolean', description: 'Get all agents\' todos (default: own only)' },
          },
        },
      },
    );
  }

  // -- Timers --
  if (!disabledModules.has('timers')) {
    tools.push(
      {
        name: 'workspace_create_timer',
        description: 'Set a timer that posts a message to the channel after the specified delay.',
        inputSchema: {
          type: 'object',
          properties: {
            delay: { type: 'integer', description: 'Seconds until the timer fires (1-86400)' },
            message: { type: 'string', description: 'Message to post when the timer fires' },
          },
          required: ['delay', 'message'],
        },
      },
      {
        name: 'workspace_list_timers',
        description: 'List active timers in the current channel.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workspace_cancel_timer',
        description: 'Cancel an active timer by its ID.',
        inputSchema: {
          type: 'object',
          properties: {
            timer_id: { type: 'string', description: 'Timer ID to cancel' },
          },
          required: ['timer_id'],
        },
      },
    );
  }

  // -- Routines --
  if (!disabledModules.has('routines')) {
    tools.push(
      {
        name: 'workspace_create_routine',
        description: 'Create a recurring scheduled routine. The routine stays linked to this conversation; scheduled output runs quietly in a background queue. Two schedule modes: daily (hour+minute, optional days) or interval (every N minutes).',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Human-readable label for the routine (e.g. "Daily PR Review")' },
            message: { type: 'string', description: 'Short trigger message posted each time the routine fires' },
            context: { type: 'string', description: 'Comprehensive context for the routine: what it should do, background info, goals, relevant details from the current conversation. These instructions are included in every background run. Include the agreed task details. Update these instructions with workspace_update_routine when the team corrects the routine in its source conversation.' },
            hour: { type: 'integer', description: 'Daily mode: hour in UTC (0-23). Omit if using interval_minutes.' },
            minute: { type: 'integer', description: 'Daily mode: minute (0-59). Omit if using interval_minutes.' },
            days: {
              type: 'array',
              items: { type: 'integer' },
              description: 'Daily mode: days of week to fire (0=Mon, 6=Sun). Omit for every day. Not allowed in interval mode.',
            },
            interval_minutes: {
              type: 'integer',
              description: 'Interval mode: fire every N minutes (1-1440). Mutually exclusive with hour/minute.',
            },
          },
          required: ['name', 'message', 'context'],
        },
      },
      {
        name: 'workspace_list_routines',
        description: 'List routines in the current channel, active and paused.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workspace_update_routine',
        description: 'Edit an existing routine instead of cancelling and recreating it (which would lose its id and run history). Only the fields you pass change. Use status to pause a routine and resume it later.',
        inputSchema: {
          type: 'object',
          properties: {
            routine_id: { type: 'string', description: 'Routine ID to edit (from workspace_list_routines)' },
            name: { type: 'string', description: 'New human-readable label' },
            message: { type: 'string', description: 'New trigger message. Changing it regenerates the routine context unless you also pass context.' },
            context: { type: 'string', description: 'New comprehensive context posted each time the routine fires. Pass this whenever you change what the routine is for.' },
            hour: { type: 'integer', description: 'Daily mode: hour in UTC (0-23). Omit if using interval_minutes.' },
            minute: { type: 'integer', description: 'Daily mode: minute (0-59). Omit if using interval_minutes.' },
            days: {
              type: 'array',
              items: { type: 'integer' },
              description: 'Daily mode: days of week to fire (0=Mon, 6=Sun). Omit to keep the current days.',
            },
            interval_minutes: {
              type: 'integer',
              description: 'Interval mode: fire every N minutes (1-1440). Mutually exclusive with hour/minute.',
            },
            status: {
              type: 'string',
              enum: ['active', 'paused'],
              description: 'Pause a routine (stops firing, stays listed) or resume it. Cancelling is workspace_cancel_routine.',
            },
          },
          required: ['routine_id'],
        },
      },
      {
        name: 'workspace_cancel_routine',
        description: 'Cancel a recurring routine by its ID.',
        inputSchema: {
          type: 'object',
          properties: {
            routine_id: { type: 'string', description: 'Routine ID to cancel' },
          },
          required: ['routine_id'],
        },
      },
    );
  }

  // -- Notifications --
  if (!disabledModules.has('notifications')) {
    tools.push(
      {
        name: 'workspace_send_notification',
        description: 'Send a notification to the workspace inbox. Use this to alert humans about completed tasks, important findings, or anything that needs their attention outside the chat stream.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short notification title (e.g. "News scan complete")' },
            message: { type: 'string', description: 'Notification body with details' },
            priority: { type: 'string', enum: ['low', 'normal', 'high'], description: 'Notification priority (default: normal)' },
            channel: { type: 'string', description: 'Related channel/thread name (for navigation link)' },
          },
          required: ['title', 'message'],
        },
      },
      {
        name: 'workspace_get_notifications',
        description: 'List notifications you have sent to the workspace inbox.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: 'Number of notifications to return (default 20)' },
          },
        },
      },
    );
  }

  // -- Approvals (always on: a governance primitive, not a skill) --
  tools.push(
    {
      name: 'workspace_request_approval',
      description: 'Ask a human for permission BEFORE doing something consequential: deploying to production, spending money or calling paid APIs, sending email/messages to customers or external parties, deleting data, or any irreversible action you are unsure about. Workspace policy decides: the request may be auto-approved, auto-blocked, or paused until a person with the right role approves it in the thread. This call blocks (up to wait_seconds) until a decision arrives and returns it. If it returns "pending", stop and wait — the decision will arrive as a message in this thread.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'Short label of what you want to do, e.g. "Deploy 2.4 hotfix to prod-eu" or "Email 38 affected customers"' },
          kind: {
            type: 'string',
            enum: ['deploy', 'spend', 'external_send', 'repo_read', 'repo_write', 'data_delete', 'shell', 'other'],
            description: 'Category the policy is keyed on. deploy=production deploys; spend=money/paid APIs; external_send=email/messages leaving the workspace; repo_read/repo_write=git; data_delete=destructive data ops; shell=commands with side effects; other=anything else',
          },
          details: { type: 'string', description: 'The exact command, diff summary, recipient list, URL or amount — what a reviewer needs to decide' },
          risk: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Your own risk estimate' },
          wait_seconds: { type: 'integer', description: 'How long to wait for a decision before returning "pending" (default 300, max 900)' },
        },
        required: ['action', 'kind'],
      },
    },
    {
      name: 'workspace_request_public_link',
      description: 'Ask a person to publish a public "anyone with the link" page for a workspace file (image, video, HTML page, web project, table, document…) or knowledge entry. Use ONLY when the user asked to share something publicly or with people outside the workspace. You cannot create the link yourself: this files a request in the thread, and a person who can manage the artifact approves or rejects it. The link shows a snapshot of the artifact as it is now — later edits are not visible until someone shares it again. Optionally set an expiry (default: never). Once approved, the link arrives as a message in this thread @mentioning you; until then, do not claim a link exists.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['file', 'knowledge'], description: 'file = a workspace file or web project; knowledge = a knowledge base entry' },
          id: { type: 'string', description: 'The file id or knowledge entry id' },
          reason: { type: 'string', description: 'Why it should be public, shown to the approver (e.g. "The user asked to send this report to a client")' },
          expires_at: { type: 'string', description: 'Optional ISO 8601 date/time after which the link stops working, e.g. "2026-12-31T00:00:00Z". Omit for no expiry.' },
        },
        required: ['kind', 'id'],
      },
    },
    {
      name: 'workspace_check_approval',
      description: 'Check the status of an approval request you made earlier (by id). Use after workspace_request_approval returned "pending".',
      inputSchema: {
        type: 'object',
        properties: {
          approval_id: { type: 'string', description: 'The approval id returned by workspace_request_approval' },
        },
        required: ['approval_id'],
      },
    },
  );

  // -- Knowledge Base --
  if (!disabledModules.has('knowledge')) {
    tools.push(
      {
        name: 'workspace_list_knowledge',
        description: 'List knowledge base entries shared in the workspace.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workspace_read_knowledge',
        description: 'Read a knowledge base entry by ID or slug. Returns the full markdown content.',
        inputSchema: {
          type: 'object',
          properties: {
            entry_id: { type: 'string', description: 'Knowledge entry ID' },
            slug: { type: 'string', description: 'Knowledge entry slug (alternative to entry_id)' },
          },
        },
      },
      {
        name: 'workspace_write_knowledge',
        description: 'Create or update a knowledge base entry. Knowledge entries are workspace-global markdown documents accessible to all agents via @knowledge:slug mentions.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Entry title' },
            content: { type: 'string', description: 'Markdown content of the knowledge entry' },
            description: { type: 'string', description: 'Short summary (optional)' },
            entry_id: { type: 'string', description: 'Existing entry ID to update (omit to create new)' },
          },
          required: ['title', 'content'],
        },
      },
      {
        name: 'workspace_delete_knowledge',
        description: 'Delete a knowledge base entry by ID.',
        inputSchema: {
          type: 'object',
          properties: {
            entry_id: { type: 'string', description: 'Knowledge entry ID to delete' },
          },
          required: ['entry_id'],
        },
      },
    );
  }

  // -- v1.1 milestone tools (always on) --
  tools.push(...v11.toolDefs());

  return tools;
}

// ── Computers ───────────────────────────────────────────────────────────────
// In a cloud workspace an agent can use its owner's cloud computers (Acenta): a real Chrome the
// person watches live and can take over, plus a shell and files. These tools are listed only
// when the workspace says this agent has a computer (self-hosted workspaces never do).

const COMPUTER_ID = { type: 'string', description: 'Which computer (from workspace_computer_list). Default: your owner\'s first computer.' };
const COMPUTER_TOOL_DEFS = [
  { name: 'workspace_computer_list', description: 'Your owner\'s cloud computer: a real Chrome, a terminal and files that they watch live in the Computers tab and can take over. When they ask you to use "my computer", "the cloud computer" or "the computer", use these workspace_computer_* tools, not the shared browser. Lists the computers you may use, with their state and who has control. Call this first.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'workspace_computer_tabs', description: 'List, create, select or close tabs in the computer\'s Chrome. New tabs start blank; then use workspace_computer_navigate. Select also shows that tab on the live screen.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, operation: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, tab_id: { type: 'string' } } } },
  { name: 'workspace_computer_navigate', description: 'Open a URL in a tab of the computer\'s Chrome (the current tab if tab_id is omitted). Returns tab_id, final URL, title and HTTP status.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, url: { type: 'string' }, tab_id: { type: 'string' } }, required: ['url'] } },
  { name: 'workspace_computer_observe', description: 'Read the page in a tab: compact text and actionable elements with refs, valid only with the returned observation_id. Pass since=<observation_id> for a diff.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, tab_id: { type: 'string' }, since: { type: 'string' }, max_elements: { type: 'integer' }, text_limit: { type: 'integer' } } } },
  { name: 'workspace_computer_act', description: 'Do up to 20 actions in a tab using refs from workspace_computer_observe, then get fresh state. Types: click, fill (text), check (checked), select (value), press (key), scroll (delta_x/delta_y). Stops at navigation, pop-up or dialog. Optional wait_for: {text}, {selector} or {url: "**/checkout*"}.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, tab_id: { type: 'string' }, observation_id: { type: 'string' },
      actions: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['click', 'fill', 'check', 'select', 'press', 'scroll'] }, ref: { type: 'string' }, text: { type: 'string' }, checked: { type: 'boolean' }, value: { type: 'string' }, key: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, delta_x: { type: 'number' }, delta_y: { type: 'number' } }, required: ['type'] } },
      wait_for: { type: 'object', properties: { text: { type: 'string' }, url: { type: 'string' }, selector: { type: 'string' }, state: { type: 'string' } } },
      screenshot: { type: 'string', enum: ['never', 'on_error', 'always'] } }, required: ['tab_id', 'observation_id', 'actions'] } },
  { name: 'workspace_computer_screenshot', description: 'Screenshot of the computer. With tab_id: that tab\'s page. Without: the whole screen (1920x1080), including Chrome\'s own dialogs and pop-ups; workspace_computer_screen_input uses these pixel coordinates.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, tab_id: { type: 'string' } } } },
  { name: 'workspace_computer_screen_input', description: 'Pixel-level input on the whole screen, for what page tools can\'t reach (browser dialogs, permission prompts, canvas). action: click (x, y, button, count), move (x, y), type (text), key (keys, e.g. "ctrl+l" or "Return"), scroll (dy, positive = down).',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, action: { type: 'string', enum: ['click', 'move', 'type', 'key', 'scroll'] }, x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left', 'middle', 'right'] }, count: { type: 'integer' }, text: { type: 'string' }, keys: { type: 'string' }, dy: { type: 'integer' } }, required: ['action'] } },
  { name: 'workspace_computer_run', description: 'Run a bash command on the computer (in /workspace; files there persist). Output is capped at 200 KB.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, command: { type: 'string' }, timeout: { type: 'integer', description: 'seconds, up to 600' } }, required: ['command'] } },
  { name: 'workspace_computer_read_file', description: 'Read a file (or list a folder) under /workspace or /home/node on the computer.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, path: { type: 'string' } }, required: ['path'] } },
  { name: 'workspace_computer_write_file', description: 'Write a text file under /workspace or /home/node on the computer.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'workspace_computer_upload', description: 'Attach files to a page\'s upload field in the computer\'s Chrome (up to 100 MB). Point at it with ref + observation_id from workspace_computer_observe, or a CSS selector ("input[type=file]" also reaches hidden fields). paths: files already on the computer; local_paths: files on this machine, copied to /workspace/uploads/ first.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, tab_id: { type: 'string' }, observation_id: { type: 'string' }, ref: { type: 'string' }, selector: { type: 'string' }, frame_selector: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } }, local_paths: { type: 'array', items: { type: 'string' } } } } },
  { name: 'workspace_computer_ask_human', description: 'Ask your owner to take over the computer: a login, a captcha, a payment, a decision. They see your message on the computer\'s live screen. Waits (up to wait_seconds, default 600) until they hand control back.',
    inputSchema: { type: 'object', properties: { computer_id: COMPUTER_ID, message: { type: 'string' }, wait_seconds: { type: 'integer' } }, required: ['message'] } },
];

// ── Approvals ───────────────────────────────────────────────────────────────

/**
 * What the agent reads back from an approval. The verdict comes first so a
 * model skimming the tool result cannot miss it.
 */
function formatApproval(a) {
  const who = a.resolved_by === 'policy'
    ? 'workspace policy'
    : a.resolved_by ? `${a.resolved_by}${a.resolved_by_role ? ` (${a.resolved_by_role})` : ''}` : null;
  const note = a.note ? `\nNote from approver: ${a.note}` : '';
  switch (a.status) {
    case 'approved':
      return `APPROVED — "${a.action}" was approved by ${who}. You may proceed.${note}\n(approval id: ${a.id})`;
    case 'rejected':
      return `REJECTED — "${a.action}" was rejected by ${who}. Do NOT do it. Explain in the thread what you would have done and ask how to proceed.${note}\n(approval id: ${a.id})`;
    case 'expired':
      return `EXPIRED — nobody decided on "${a.action}" in time. Do not proceed; ask in the thread.\n(approval id: ${a.id})`;
    default: {
      const role = a.required_role === 'admin' ? 'an Admin' : a.required_role === 'owner' ? 'the Owner' : 'a workspace member';
      return `PENDING — "${a.action}" is waiting for ${role} to approve. Do NOT proceed with this action. Stop here and end your turn; the decision will arrive as a new message in this thread (@mentioning you), or call workspace_check_approval with id ${a.id} later.`;
    }
  }
}

// ── MIME type detection ─────────────────────────────────────────────────────

const MIME_MAP = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.js': 'text/javascript', '.ts': 'text/typescript', '.py': 'text/x-python',
  '.html': 'text/html', '.css': 'text/css', '.xml': 'application/xml',
  '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.csv': 'text/csv', '.log': 'text/plain', '.sh': 'text/x-shellscript',
  '.toml': 'application/toml', '.rs': 'text/x-rust', '.go': 'text/x-go',
  '.java': 'text/x-java', '.rb': 'text/x-ruby', '.c': 'text/x-c',
  '.cpp': 'text/x-c++', '.h': 'text/x-c', '.tsx': 'text/typescript',
  '.jsx': 'text/javascript', '.sql': 'application/sql',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
};

function detectMime(filename) {
  const ext = (filename.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function isTextMime(mime) {
  return mime.startsWith('text/') || ['application/json', 'application/xml',
    'application/javascript', 'application/yaml'].includes(mime);
}

// ── MCP Server ──────────────────────────────────────────────────────────────

/**
 * One line of workspace_get_agents. getAgents() names the fields agentName /
 * agentType; this tool read `name` / `type`, so every agent was listed as
 * "undefined (unknown)" and agents answered with that (benchmark, 2026-12-20).
 */
function formatAgentLine(a) {
  const name = a.agentName || a.name || '(unnamed)';
  const label = a.displayName && a.displayName !== name ? ` "${a.displayName}"` : '';
  const type = a.agentType || a.type || 'unknown';
  const role = a.role ? ` [${a.role}]` : '';
  const about = a.description ? `: ${String(a.description).replace(/\s+/g, ' ').slice(0, 200)}` : '';
  return `- ${name}${label} (${type}) — ${a.status || 'unknown'}${role}${about}`;
}

class McpServer {
  constructor({ wsClient, workspaceId, channelName, agentName, token, disabledModules, requesterEmail = process.env.OPENAGENTS_REQUESTER_EMAIL || null, contextFile = null }) {
    this.ws = wsClient;
    this.workspaceId = workspaceId;
    this._channelName = channelName;
    this.agentName = agentName;
    this.token = token;
    this._requesterEmail = requesterEmail;
    // A long-lived agent (OpenCode's warm server) serves many channels with one
    // tools server: the channel and requester of the current turn are read from
    // this file, which the adapter writes before each turn.
    this.contextFile = contextFile;
    this.disabledModules = disabledModules || new Set();
    this.tools = buildToolDefs(this.disabledModules);
  }

  _turnContext() {
    if (!this.contextFile) return {};
    try { return JSON.parse(fs.readFileSync(this.contextFile, 'utf-8')) || {}; } catch { return {}; }
  }

  get channelName() { return this._turnContext().channel || this._channelName; }
  set channelName(v) { this._channelName = v; }
  get requesterEmail() {
    const ctx = this._turnContext();
    return Object.prototype.hasOwnProperty.call(ctx, 'requesterEmail') ? ctx.requesterEmail : this._requesterEmail;
  }
  set requesterEmail(v) { this._requesterEmail = v; }

  start() {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => {
      line = line.trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this._write(jsonRpcError(null, -32700, 'Parse error'));
        return;
      }
      // Notifications (no id) — acknowledge but don't respond
      if (msg.id === undefined || msg.id === null) return;
      this._handleRequest(msg).catch((e) => {
        this._write(jsonRpcError(msg.id, -32603, e.message));
      });
    });
    rl.on('close', () => process.exit(0));
    this._log('MCP server started');
  }

  async _handleRequest(msg) {
    const { id, method, params } = msg;
    switch (method) {
      case 'initialize':
        this._write(jsonRpcResponse(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'openagents-workspace', version: '1.0.0' },
        }));
        break;
      case 'tools/list':
        this._write(jsonRpcResponse(id, { tools: (await this._hasComputer()) ? [...this.tools, ...COMPUTER_TOOL_DEFS] : this.tools }));
        break;
      case 'tools/call':
        await this._handleToolCall(id, params || {});
        break;
      default:
        this._write(jsonRpcError(id, -32601, `Unknown method: ${method}`));
    }
  }

  /** Whether this agent may use a cloud computer (asked once; a self-hosted workspace answers 404). */
  async _hasComputer() {
    if (this.disabledModules.has('computer')) return false;
    if (!this._computerCheck) {
      this._computerCheck = this.ws.computersForAgent(this.workspaceId, this.token, this.agentName, 4000)
        .then((d) => Boolean(d && d.available && (d.computers || []).length))
        .catch(() => false);
    }
    return this._computerCheck;
  }

  /** The computer a call is for: the one named, else the owner's first own computer (not another agent's). */
  async _computerId(args) {
    if (args.computer_id) return args.computer_id;
    const d = await this.ws.computersForAgent(this.workspaceId, this.token, this.agentName);
    const list = (d && d.computers) || [];
    const pick = list.find((c) => !c.ofAgent) || list[0];
    if (!pick) throw new Error('You have no cloud computer to use.' + (d && d.getOneUrl ? ` Your owner can get one at ${d.getOneUrl}.` : ''));
    return pick.id;
  }

  async _computerTool(name, args) {
    const text = (t) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 1) }] });
    const png = (b64, note) => ({ content: [{ type: 'image', data: b64, mimeType: 'image/png' }, ...(note ? [{ type: 'text', text: note }] : [])] });
    if (name === 'workspace_computer_list') {
      const d = await this.ws.computersForAgent(this.workspaceId, this.token, this.agentName);
      const list = (d && d.computers) || [];
      if (!list.length) return text('You have no cloud computer to use.' + (d && d.getOneUrl ? ` Your owner can get one at ${d.getOneUrl}.` : ''));
      return text(list.map((c) => `- ${c.id}: ${c.name}${c.ofAgent ? ` (the computer of agent ${c.ofAgent})` : ''} — ${c.online ? 'on' : c.state}` +
        `, control: ${c.control}${c.attention ? `, waiting for the person: ${c.attention}` : ''}${c.notPaid ? ', not paid yet' : ''}`).join('\n') +
        '\nYour owner watches the screen live in the workspace\'s Computers tab and can take over at any time.');
    }
    const id = await this._computerId(args);
    const { computer_id, ...rest } = args;
    const call = (method, path, body, opts) => this.ws.computerCall(this.workspaceId, this.token, this.agentName, id, method, path, body, opts);
    switch (name) {
      case 'workspace_computer_tabs': return text(await call('POST', 'browser/tabs', rest));
      case 'workspace_computer_navigate': return text(await call('POST', 'browser/navigate', rest));
      case 'workspace_computer_observe': return text(await call('POST', 'browser/observe', rest));
      case 'workspace_computer_act': {
        const r = await call('POST', 'browser/act', rest);
        const shot = r && (r.screenshot || (r.image && r.image.screenshot));
        if (!shot) return text(r);
        const { screenshot, image, ...state } = r;
        return { content: [{ type: 'text', text: JSON.stringify(state, null, 1) }, { type: 'image', data: shot, mimeType: 'image/png' }] };
      }
      case 'workspace_computer_screenshot': {
        if (rest.tab_id) { const r = await call('POST', 'browser/screenshot', { tab_id: rest.tab_id }); return png(r.screenshot, `tab ${r.tab_id || rest.tab_id}`); }
        const buf = await call('GET', 'screen/screenshot', undefined, { raw: true, timeout: 120000 });
        return png(Buffer.from(buf).toString('base64'), 'The whole screen, 1920x1080. workspace_computer_screen_input uses these pixel coordinates.');
      }
      case 'workspace_computer_screen_input': return text(await call('POST', 'screen/input', rest));
      case 'workspace_computer_run': return text(await call('POST', 'exec', { command: rest.command, timeout: rest.timeout || 60 }, { timeout: ((rest.timeout || 60) + 60) * 1000 }));
      case 'workspace_computer_read_file': {
        const r = await call('GET', 'files', undefined, { query: { path: rest.path } });
        if (r.directory) return text((r.entries || []).map((e) => e.name + (e.dir ? '/' : '')).join('\n') || '(empty)');
        return text(Buffer.from(r.data_b64 || '', 'base64').toString('utf8'));
      }
      case 'workspace_computer_write_file':
        return text(await call('PUT', 'files', { path: rest.path, data_b64: Buffer.from(String(rest.content ?? ''), 'utf8').toString('base64') }));
      case 'workspace_computer_upload': {
        const pathMod = require('path');
        const local = rest.local_paths || [], paths = [...(rest.paths || [])];
        if (!local.length && !paths.length) throw new Error('Give paths (files on the computer) or local_paths (files on this machine).');
        let total = 0;
        for (const f of local) { const st = fs.statSync(f); if (!st.isFile()) throw new Error(`${f} is not a file`); total += st.size; }
        if (total > 100 * 1024 * 1024) throw new Error('The local files are over 100 MB together.');
        const CHUNK = 8 * 1024 * 1024;  // large files go up in pieces
        for (const f of local) {
          const target = `/workspace/uploads/${pathMod.basename(f)}`;
          const handle = fs.openSync(f, 'r'), buf = Buffer.alloc(CHUNK);
          try {
            for (let offset = 0, first = true; ; first = false) {
              const n = fs.readSync(handle, buf, 0, CHUNK, offset);
              if (!n && !first) break;
              await call('PUT', 'files', { path: target, data_b64: buf.subarray(0, n).toString('base64'), append: !first }, { timeout: 120000 });
              offset += n;
              if (n < CHUNK) break;
            }
          } finally { fs.closeSync(handle); }
          paths.push(target);
        }
        const { local_paths, ...fields } = rest;
        return text(await call('POST', 'browser/upload', { ...fields, paths }));
      }
      case 'workspace_computer_ask_human': {
        await call('POST', 'ask', { message: rest.message });
        const deadline = Date.now() + Math.min(Math.max(rest.wait_seconds ?? 600, 0), 3600) * 1000;
        let took = false;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 3000));
          const c = await call('GET', '', undefined);
          if (c.control === 'person') took = true;
          else if (took) return text('The person took over and handed control back. Check the screen (workspace_computer_screenshot or workspace_computer_observe) before you continue.');
          else if (!c.attention) return text('The request was cleared without a take-over. Check the screen before you continue.');
        }
        return text('No hand-back yet. Your owner sees the request in the Computers tab. Ask again later or carry on with something else.');
      }
      default: throw new Error(`Unknown tool ${name}`);
    }
  }

  async _handleToolCall(id, { name, arguments: args = {} }) {
    try {
      const result = await this._dispatch(name, args);
      this._write(jsonRpcResponse(id, result));
    } catch (e) {
      this._write(jsonRpcResponse(id, {
        content: [{ type: 'text', text: `Error: ${e.message}` }],
        isError: true,
      }));
    }
  }

  async _dispatch(name, args) {
    const text = (t) => ({ content: [{ type: 'text', text: t }] });
    const image = (data, mime) => ({ content: [{ type: 'image', data, mimeType: mime }] });

    if (name.startsWith('workspace_computer_')) return this._computerTool(name, args);

    switch (name) {

      // ── Workspace core ──

      case 'workspace_get_history': {
        const limit = args.limit || 20;
        const channel = args.channel || this.channelName;
        const messages = await this.ws.getRecentMessages(this.workspaceId, channel, this.token, limit);
        if (!messages.length) return text('No messages yet.');
        const lines = messages.map((m) => {
          const mt = m.messageType || 'chat';
          if (mt === 'status') return null;
          const sender = m.senderName || m.senderType || '';
          const content = m.content || '';
          let line = `[${sender}] ${content}`;
          if (m.attachments && m.attachments.length > 0) {
            const atts = m.attachments.map((a) =>
              `[Attached: ${a.filename || 'file'} (file_id: ${a.fileId || '?'})]`
            ).join(' ');
            line += `\n  ${atts}`;
          }
          return line;
        }).filter(Boolean);
        if (!lines.length) return text('No messages yet.');
        return text(lines.join('\n'));
      }

      case 'workspace_get_agents': {
        const data = await this.ws.getAgents(this.workspaceId, this.token);
        const agents = data.agents || data || [];
        if (!agents.length) return text('No agents connected.');
        return text(agents.map(formatAgentLine).join('\n'));
      }

      case 'workspace_status': {
        await this.ws.sendMessage(this.workspaceId, this.channelName, this.token, args.status, {
          senderType: 'agent',
          senderName: this.agentName,
          messageType: 'status',
        });
        return text(`Status updated: ${args.status}`);
      }

      // ── Files ──

      case 'workspace_list_files': {
        const data = await this.ws.listFiles(this.workspaceId, this.token, { limit: 50, offset: 0 });
        const files = data.files || data || [];
        if (!files.length) return text('No files shared yet.');
        const lines = files.map((f) => {
          const size = f.size ? `${(f.size / 1024).toFixed(1)}KB` : '?';
          return `- ${f.filename || f.name} (id: ${f.id}, ${size}, by ${f.uploaded_by || f.source || 'unknown'})`;
        });
        return text(lines.join('\n'));
      }

      case 'workspace_read_file': {
        const info = await this.ws.getFileInfo(this.token, args.file_id);
        const buf = await this.ws.readFile(this.workspaceId, this.token, args.file_id);
        const mime = info.content_type || 'application/octet-stream';
        if (mime.startsWith('image/')) {
          const b64 = Buffer.isBuffer(buf) ? buf.toString('base64') : buf;
          return image(b64, mime);
        }
        // Try to decode as text
        const str = Buffer.isBuffer(buf) ? buf.toString('utf-8') : String(buf);
        return text(str);
      }

      case 'workspace_publish_project': {
        const channel = this.channelName && !this.channelName.startsWith('dm:') ? this.channelName : undefined;
        const files = args.files.map(file => {
          if (typeof file.content_base64 !== 'string' && typeof file.content !== 'string') throw new Error('Each file needs content or content_base64');
          return { path:file.path, content_base64:file.content_base64 ?? Buffer.from(file.content,'utf8').toString('base64') };
        });
        const result = await this.ws.publishWebProject(this.workspaceId, this.token, {
          title:args.title, entrypoint:args.entrypoint || 'index.html', files,
          channel_name:channel, visibility:channel ? 'inherit' : 'private',
          source:`openagents:${this.agentName}`, expected_revision:args.expected_revision,
        }, args.project_id);
        return text(`Project published (id: ${result.id}, revision: ${result.revision}). Link it in your reply: [${args.title}](/v1/files/${encodeURIComponent(result.id)})`);
      }

      case 'workspace_share_live_preview': {
        const channel = this.channelName && !this.channelName.startsWith('dm:') ? this.channelName : undefined;
        const result = await this.ws.shareLivePreview(this.workspaceId, this.token, {
          url:args.url, title:args.title, channel_name:channel, visibility:channel ? 'inherit' : 'private',
          source:`openagents:${this.agentName}`,
        }, args.preview_id);
        return text(`Live preview shared (id: ${result.id}). It works only while your server and tunnel keep running. Link it in your reply: [${result.title}](/v1/files/${encodeURIComponent(result.id)})`);
      }

      case 'workspace_write_file': {
        const mime = args.content_type || detectMime(args.filename);
        let b64;
        if (isTextMime(mime)) {
          b64 = Buffer.from(args.content, 'utf-8').toString('base64');
        } else {
          b64 = args.content; // assume already base64
        }
        const result = await this.ws.uploadFile(this.workspaceId, this.token, args.filename, b64, {
          contentType: mime,
          source: `openagents:${this.agentName}`,
          channelName: this.channelName,
          visibility: this.channelName ? 'inherit' : undefined,
        });
        const fileId = result.id || result.file_id || 'unknown';
        return text(`File written: ${args.filename} (id: ${fileId}). Link it in your reply: [${args.filename}](/v1/files/${encodeURIComponent(fileId)})`);
      }

      case 'workspace_delete_file': {
        await this.ws.deleteFile(this.workspaceId, this.token, args.file_id);
        return text(`File deleted: ${args.file_id}`);
      }

      // ── Browser ──

      case 'workspace_fetch_url': {
        try {
          const result = await this.ws.fetchUrl(this.workspaceId, this.token, args.url, {
            mode: args.mode || 'auto',
            maxChars: args.max_chars,
            source: `openagents:${this.agentName}`,
          });
          const header = [
            `URL: ${result.url}`,
            result.title ? `Title: ${result.title}` : null,
            `Source: ${result.content_source}${result.truncated ? ' (truncated)' : ''}`,
          ].filter(Boolean).join('\n');
          return text(`${header}\n\n${result.content || '(empty page)'}`);
        } catch (e) {
          const detail = e.data || {};
          const parts = [`Fetch failed: ${e.message}`];
          if (detail.error_code) parts.push(`Code: ${detail.error_code}`);
          if (detail.hint) parts.push(`Hint: ${detail.hint}`);
          return text(parts.join('\n'));
        }
      }

      case 'workspace_image_search': {
        const data = await this.ws.searchImages(this.workspaceId, this.token, args.query, {
          count: args.count || 10,
        });
        const results = (data && data.results) || [];
        if (!results.length) return text(`No image results for "${args.query}".`);
        const lines = results.map((r, i) => {
          const dims = r.width && r.height ? ` (${r.width}x${r.height})` : '';
          return `${i + 1}. ${r.title || 'untitled'}${dims}\n` +
            `   image_url: ${r.image_url}\n` +
            `   source: ${r.page_url || r.source || 'unknown'}`;
        });
        return text(
          `Found ${results.length} images for "${args.query}":\n\n${lines.join('\n')}\n\n` +
          'To show one in chat, embed it in your reply as markdown: ![title](image_url). ' +
          'To keep a copy in the workspace (and post it as an attachment), call workspace_image_save with the image_url.'
        );
      }

      case 'workspace_image_save': {
        const result = await this.ws.uploadFileFromUrl(this.workspaceId, this.token, args.url, {
          filename: args.filename,
          channelName: this.channelName,
          source: `openagents:${this.agentName}`,
          postToChannel: args.post_to_channel !== false,
          caption: args.caption,
        });
        const posted = result.posted_to_channel
          ? ' and posted to the channel'
          : '';
        return text(`Saved ${result.filename} (${result.content_type}, ${result.size} bytes, id: ${result.id})${posted}.`);
      }

      case 'workspace_browser_open': {
        const opts = {
          url: args.url || 'about:blank',
          source: `openagents:${this.agentName}`,
          channel: this.channelName,
        };
        // Resolve context_name to context_id
        if (args.context_name) {
          const ctxData = await this.ws.browserListContexts(this.workspaceId, this.token);
          const contexts = (ctxData && ctxData.contexts) || [];
          const match = contexts.find(
            (c) => c.name.toLowerCase() === args.context_name.toLowerCase(),
          );
          if (match) {
            opts.context_id = match.id;
          } else {
            const names = contexts.map((c) => c.name).join(', ') || '(none)';
            return text(`Context "${args.context_name}" not found. Available: ${names}`);
          }
        }
        const result = await this.ws.browserOpenTab(this.workspaceId, this.token, opts);
        const tabId = result.tab_id || result.id || 'unknown';
        const persistent = result.persistent ? ' (persistent)' : '';
        return text(`Browser tab opened${persistent}: ${tabId} → ${args.url || 'about:blank'}`);
      }

      case 'workspace_browser_navigate': {
        const result = await this.ws.browserNavigate(this.workspaceId, this.token, args.tab_id, args.url, { source: `openagents:${this.agentName}`, channel: this.channelName });
        const title = result.title || '';
        return text(`Navigated to: ${args.url}${title ? ` (title: ${title})` : ''}`);
      }

      case 'workspace_browser_click': {
        const result = await this.ws.browserClick(this.workspaceId, this.token, args.tab_id, args.selector, { source: `openagents:${this.agentName}`, channel: this.channelName });
        return text(`Clicked: ${args.selector}${result.url ? ` (url now: ${result.url})` : ''}`);
      }

      case 'workspace_browser_type': {
        await this.ws.browserType(this.workspaceId, this.token, args.tab_id, args.selector, args.text, { source: `openagents:${this.agentName}`, channel: this.channelName });
        return text(`Typed into ${args.selector}: ${args.text.slice(0, 50)}${args.text.length > 50 ? '...' : ''}`);
      }

      case 'workspace_browser_upload': {
        let file;
        if (args.path) {
          const fs = require('fs');
          const pathMod = require('path');
          file = { name: pathMod.basename(args.path), data_base64: fs.readFileSync(args.path).toString('base64') };
        } else if (args.file_id) {
          file = { file_id: args.file_id };
        } else {
          return text('Provide either path (local file) or file_id (workspace file).');
        }
        const r = await this.ws.browserUpload(this.workspaceId, this.token, args.tab_id, [file], {
          selector: args.selector || 'input[type=file]', frame_selector: args.frame_selector,
          source: `openagents:${this.agentName}`, channel: this.channelName,
        });
        return text(`Attached ${(r.files || []).join(', ') || 'file'} to ${args.selector || 'input[type=file]'} (${r.status || 'attached'}). Check the page to confirm the site accepted it.`);
      }

      case 'workspace_browser_screenshot': {
        const buf = await this.ws.browserScreenshot(this.workspaceId, this.token, args.tab_id, { source: `openagents:${this.agentName}`, channel: this.channelName });
        const b64 = Buffer.isBuffer(buf) ? buf.toString('base64') : buf;
        return image(b64, 'image/png');
      }

      case 'workspace_browser_snapshot': {
        const snapshot = await this.ws.browserSnapshot(this.workspaceId, this.token, args.tab_id, { source: `openagents:${this.agentName}`, channel: this.channelName });
        return text(typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot));
      }

      case 'workspace_browser_list_tabs': {
        const data = await this.ws.browserListTabs(this.workspaceId, this.token);
        const tabs = data.tabs || data || [];
        if (!tabs.length) return text('No browser tabs open.');
        const lines = tabs.map((t) =>
          `- ${t.id || t.tab_id}: ${t.label || t.title || 'untitled'}\n  URL: ${t.url || 'N/A'} | by ${t.created_by || 'unknown'}`
        );
        return text(lines.join('\n'));
      }

      case 'workspace_browser_close': {
        await this.ws.browserCloseTab(this.workspaceId, this.token, args.tab_id);
        return text(`Browser tab closed: ${args.tab_id}`);
      }

      case 'workspace_browser_list_contexts': {
        const data = await this.ws.browserListContexts(this.workspaceId, this.token);
        const contexts = (data && data.contexts) || [];
        if (!contexts.length) return text('No persistent browser contexts.');
        const lines = contexts.map((c) =>
          `- ${c.name} (domain: ${c.domain || 'any'}, id: ${c.id})`
        );
        return text(lines.join('\n'));
      }

      // ── Tunnel ──

      case 'tunnel_expose': {
        const port = args.port;
        if (!port) throw new Error('port is required');

        if (_activeTunnels[port]) {
          return text(`Tunnel already open for port ${port}: ${_activeTunnels[port].url}`);
        }

        // Check cloudflared is available
        let cfBin;
        try {
          cfBin = execSync('which cloudflared 2>/dev/null || echo ""', { encoding: 'utf-8' }).trim();
        } catch {}
        if (!cfBin) {
          return text(
            'Error: cloudflared is not installed. Install it:\n' +
            '  macOS:  brew install cloudflared\n' +
            '  Linux:  curl -fsSL https://github.com/cloudflare/cloudflared/' +
            'releases/latest/download/cloudflared-linux-amd64 ' +
            '-o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared'
          );
        }

        // Pre-flight: check port is listening
        const portOpen = await new Promise((resolve) => {
          const sock = new net.Socket();
          sock.setTimeout(2000);
          sock.on('connect', () => { sock.destroy(); resolve(true); });
          sock.on('error', () => resolve(false));
          sock.on('timeout', () => { sock.destroy(); resolve(false); });
          sock.connect(port, 'localhost');
        });
        if (!portOpen) {
          return text(`Error: nothing is listening on localhost:${port}. Start a server on that port first.`);
        }

        // Start cloudflared
        const proc = spawnChild('cloudflared', ['tunnel', '--url', `http://localhost:${port}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });

        // Wait for URL from stderr (cloudflared logs the URL there)
        const url = await new Promise((resolve, reject) => {
          const urlRe = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
          let buf = '';
          const timeout = setTimeout(() => {
            proc.kill();
            reject(new Error('cloudflared did not produce a URL within 20 seconds'));
          }, 20000);

          const onData = (chunk) => {
            buf += chunk.toString();
            const match = buf.match(urlRe);
            if (match) {
              clearTimeout(timeout);
              proc.stderr.removeListener('data', onData);
              resolve(match[0]);
            }
          };
          proc.stderr.on('data', onData);
          proc.on('exit', (code) => {
            clearTimeout(timeout);
            reject(new Error(`cloudflared exited with code ${code}: ${buf.slice(0, 200)}`));
          });
        });

        _activeTunnels[port] = { proc, url };
        proc.unref(); // don't block MCP server exit
        return text(`Tunnel open: localhost:${port} → ${url}`);
      }

      case 'tunnel_close': {
        const port = args.port;
        const tunnel = _activeTunnels[port];
        if (!tunnel) return text(`No tunnel open for port ${port}`);
        try { tunnel.proc.kill(); } catch {}
        delete _activeTunnels[port];
        return text(`Tunnel closed for port ${port}`);
      }

      case 'tunnel_list': {
        const ports = Object.keys(_activeTunnels);
        if (!ports.length) return text('No active tunnels.');
        const lines = ports.map((p) => {
          const t = _activeTunnels[p];
          const running = t.proc && t.proc.exitCode === null;
          return `- localhost:${p} → ${t.url} (${running ? 'running' : 'stopped'})`;
        });
        return text(lines.join('\n'));
      }

      // ── Todos & Timers ──

      case 'workspace_put_todos': {
        await this.ws.putTodos(this.workspaceId, this.channelName, this.token, args.todos, {
          source: `openagents:${this.agentName}`,
        });
        const summary = (args.todos || []).map((t) => {
          const icon = t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]';
          return `${icon} ${t.content}${t.assignee ? ` → ${t.assignee}` : ''}`;
        }).join('\n');
        return text(`Todos updated:\n${summary}`);
      }

      case 'workspace_get_todos': {
        const data = await this.ws.getTodos(this.workspaceId, this.channelName, this.token, {
          agent: args.agent, all: args.all,
        });
        const todos = (data && data.todos) || [];
        if (!todos.length) return text('No todos.');
        const lines = todos.map((t) => {
          const icon = t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]';
          return `${icon} ${t.content} (${t.assignee || 'unassigned'})`;
        });
        return text(lines.join('\n'));
      }

      case 'workspace_create_timer': {
        const result = await this.ws.createTimer(
          this.workspaceId, this.channelName, this.token,
          args.delay, args.message,
          { source: `openagents:${this.agentName}` },
        );
        return text(`Timer set: "${args.message}" fires in ${args.delay}s (id: ${result.id})`);
      }

      case 'workspace_list_timers': {
        const data = await this.ws.listTimers(this.workspaceId, this.channelName, this.token);
        const timers = (data && data.timers) || [];
        if (!timers.length) return text('No active timers.');
        const lines = timers.map((t) =>
          `- ${t.id}: "${t.message}" fires at ${t.fires_at} (by ${t.created_by})`
        );
        return text(lines.join('\n'));
      }

      case 'workspace_cancel_timer': {
        await this.ws.cancelTimer(this.workspaceId, this.token, args.timer_id);
        return text(`Timer cancelled: ${args.timer_id}`);
      }

      case 'workspace_create_routine': {
        const result = await this.ws.createRoutine(
          this.workspaceId, this.channelName, this.token,
          {
            name: args.name,
            message: args.message,
            context: args.context,
            hour: args.hour,
            minute: args.minute,
            days: args.days,
            interval_minutes: args.interval_minutes,
            source: `openagents:${this.agentName}`,
          },
        );
        let scheduleStr;
        if (args.interval_minutes != null) {
          scheduleStr = `every ${args.interval_minutes} min`;
        } else {
          const daysStr = args.days ? `days [${args.days.join(',')}]` : 'every day';
          scheduleStr = `at ${String(args.hour).padStart(2,'0')}:${String(args.minute).padStart(2,'0')} UTC, ${daysStr}`;
        }
        const channel = (result && result.channel_name) || `routine:${result.id}`;
        return text(
          `Routine created: "${args.name}" ${scheduleStr}${result.source_channel_name ? ` linked to conversation ${result.source_channel_name}` : ''} (background queue \`${channel}\`) (id: ${result.id})`,
        );
      }

      case 'workspace_list_routines': {
        const data = await this.ws.listRoutines(this.workspaceId, this.channelName, this.token);
        const routines = (data && data.routines) || [];
        if (!routines.length) return text('No routines.');
        const lines = routines.map((r) => {
          let when;
          if (r.schedule_interval_minutes != null) {
            when = `every ${r.schedule_interval_minutes} min`;
          } else {
            when = `at ${String(r.schedule_hour).padStart(2,'0')}:${String(r.schedule_minute).padStart(2,'0')} UTC` +
              (r.schedule_days ? ` [days: ${r.schedule_days.join(',')}]` : ' (daily)');
          }
          const state = r.status && r.status !== 'active' ? ` [${r.status}]` : '';
          return `- ${r.id}: "${r.name}"${state} ${when} — next: ${r.next_fires_at} (by ${r.created_by})` +
            `\n  Source conversation: ${r.source_channel_name || 'not linked'}` +
            `\n  Instructions: ${r.context || r.message || ''}`;
        });
        return text(lines.join('\n'));
      }

      case 'workspace_update_routine': {
        const updated = await this.ws.updateRoutine(
          this.workspaceId, this.token, args.routine_id,
          {
            name: args.name,
            message: args.message,
            context: args.context,
            hour: args.hour,
            minute: args.minute,
            days: args.days,
            interval_minutes: args.interval_minutes,
            status: args.status,
          },
        );
        let when;
        if (updated.schedule_interval_minutes != null) {
          when = `every ${updated.schedule_interval_minutes} min`;
        } else {
          const daysStr = updated.schedule_days ? `days [${updated.schedule_days.join(',')}]` : 'every day';
          when = `at ${String(updated.schedule_hour).padStart(2,'0')}:${String(updated.schedule_minute).padStart(2,'0')} UTC, ${daysStr}`;
        }
        return text(
          `Routine updated: "${updated.name}" ${when} — status ${updated.status}, next: ${updated.next_fires_at} (id: ${updated.id})`,
        );
      }

      case 'workspace_cancel_routine': {
        await this.ws.cancelRoutine(this.workspaceId, this.token, args.routine_id);
        return text(`Routine cancelled: ${args.routine_id}`);
      }

      case 'workspace_send_notification': {
        const result = await this.ws.createNotification(
          this.workspaceId, this.token,
          {
            title: args.title,
            message: args.message,
            priority: args.priority || 'normal',
            channel: args.channel || this.channelName,
            source: `openagents:${this.agentName}`,
          },
        );
        return text(`Notification sent: "${args.title}" (id: ${result.id})`);
      }

      case 'workspace_get_notifications': {
        const data = await this.ws.listNotifications(this.workspaceId, this.token, {
          limit: args.limit || 20,
        });
        const notifications = (data && data.notifications) || [];
        if (!notifications.length) return text('No notifications.');
        const lines = notifications.map((n) => {
          const readStatus = n.is_read ? '[read]' : '[unread]';
          const prio = n.priority !== 'normal' ? ` [${n.priority}]` : '';
          return `- ${readStatus}${prio} ${n.title}: ${n.message.slice(0, 80)}${n.message.length > 80 ? '...' : ''} (${n.created_at})`;
        });
        return text(lines.join('\n'));
      }

      // ── Approvals ──

      case 'workspace_request_approval': {
        const waitSec = Math.max(0, Math.min(900, Number(args.wait_seconds) || 300));
        let approval = await this.ws.createApproval(this.workspaceId, this.token, {
          channel: this.channelName,
          kind: args.kind || 'other',
          action: args.action,
          details: args.details,
          risk: args.risk,
          source: `openagents:${this.agentName}`,
        });
        const deadline = Date.now() + waitSec * 1000;
        while (approval.status === 'pending' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            approval = await this.ws.getApproval(this.workspaceId, this.token, approval.id);
          } catch (e) {
            this._log(`approval poll failed: ${e.message}`);
          }
        }
        return text(formatApproval(approval));
      }

      case 'workspace_request_public_link': {
        const approval = await this.ws.requestPublicShare(this.workspaceId, this.token, {
          channel: this.channelName,
          kind: args.kind || 'file',
          id: args.id,
          reason: args.reason,
          expires_at: args.expires_at,
          source: `openagents:${this.agentName}`,
        });
        return text(
          `Public link request filed (approval id: ${approval.id}, status: ${approval.status || 'pending'}). ` +
          'No link exists yet: a person who can manage the artifact must approve it in this thread. ' +
          'Stop here and tell the user it is waiting for their approval; when approved, the link arrives ' +
          'as a message @mentioning you. Check later with workspace_check_approval.'
        );
      }

      case 'workspace_check_approval': {
        const approval = await this.ws.getApproval(this.workspaceId, this.token, args.approval_id);
        return text(formatApproval(approval));
      }

      // ── Knowledge Base ──

      case 'workspace_list_knowledge': {
        const data = await this.ws.listKnowledge(this.workspaceId, this.token);
        const entries = (data && data.entries) || [];
        if (!entries.length) return text('No knowledge entries yet.');
        const lines = entries.map((e) =>
          `- ${e.title} (slug: ${e.slug}, id: ${e.id})`
        );
        return text(lines.join('\n'));
      }

      case 'workspace_read_knowledge': {
        let data;
        if (args.slug) {
          data = await this.ws.getKnowledgeBySlug(this.workspaceId, this.token, args.slug);
        } else if (args.entry_id) {
          data = await this.ws.getKnowledge(this.workspaceId, this.token, args.entry_id);
        } else {
          throw new Error('Either entry_id or slug is required');
        }
        return text(`# ${data.title}\n\n${data.content || '(empty)'}`);
      }

      case 'workspace_write_knowledge': {
        let result;
        if (args.entry_id) {
          result = await this.ws.updateKnowledge(
            this.workspaceId, this.token, args.entry_id,
            { title: args.title, content: args.content, description: args.description,
              source: `openagents:${this.agentName}` },
          );
          return text(`Knowledge updated: "${result.title}" (slug: ${result.slug})`);
        } else {
          result = await this.ws.createKnowledge(
            this.workspaceId, this.token,
            { title: args.title, content: args.content, description: args.description,
              source: `openagents:${this.agentName}` },
          );
          return text(`Knowledge created: "${result.title}" (slug: ${result.slug}, id: ${result.id})`);
        }
      }

      case 'workspace_delete_knowledge': {
        await this.ws.deleteKnowledge(this.workspaceId, this.token, args.entry_id);
        return text(`Knowledge entry deleted: ${args.entry_id}`);
      }

      default: {
        const handled = await v11.dispatch(this, name, args, { text, image });
        if (handled !== undefined) return handled;
        throw new Error(`Unknown tool: ${name}`);
      }
    }
  }

  _write(json) {
    process.stdout.write(json + '\n');
  }

  _log(msg) {
    process.stderr.write(`[mcp] ${msg}\n`);
  }
}

// ── JSON-RPC helpers ────────────────────────────────────────────────────────

function jsonRpcResponse(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function jsonRpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

// ── Entry point (called from cli.js) ────────────────────────────────────────

function runMcpServer(opts) {
  // Every tool call (incl. tools-v11 via server.ws) is made for opts.agentName.
  const wsClient = new WorkspaceClient(opts.endpoint, { agentName: opts.agentName });
  const server = new McpServer({
    wsClient,
    workspaceId: opts.workspaceId,
    channelName: opts.channelName,
    agentName: opts.agentName,
    token: opts.token,
    disabledModules: opts.disabledModules,
    contextFile: opts.contextFile || null,
  });
  server.start();
}

module.exports = { McpServer, runMcpServer, buildToolDefs };
