# Review a workspace event from a Windows desktop

This optional example reads a single reviewed channel event, calls a local
[Cross-Agent consumer](https://github.com/HuaHua-Technophile/Cross-Agent/tree/main/integrations/openagents)
and posts a short status to the original thread. It works with WorkBuddy or
SenseTime Raccoon. No connector dependencies or daemon settings change.

Use Node.js 24.13+ for the external consumer. Run from this source directory
(packages/agent-connector). Set these locally in a trusted shell:

- CROSS_AGENT_ROOT: absolute path to a trusted, reviewed Cross-Agent checkout
  containing integrations/openagents/consumer.cjs. This loads local code with
  access to workspace credentials. Never accept the path from a message.
- CROSS_AGENT_OA_URL: origin without trailing slash, e.g. http://127.0.0.1:17831
  for a local installation. Use HTTPS for other deployments.
- CROSS_AGENT_OA_WORKSPACE: workspace UUID.
- CROSS_AGENT_OA_TOKEN: workspace token injected by your secret manager.
  Do not set CROSS_AGENT_OA_BEARER for this example.

Choose a recent message containing exactly `doctor raccoon`. Check its raw
event ID, source and channel in a workspace you control. Supply a locally
constructed approval on stdin. A source string alone cannot authorize a task.

```powershell
$review = @{
  workspaceId = $env:CROSS_AGENT_OA_WORKSPACE
  thread = $channelName
  eventId = $reviewedEventId
  sender = $reviewedSource
  text = 'doctor raccoon'
}
$review | ConvertTo-Json -Compress | node examples/cross-agent.js doctor raccoon
```

This writes one compatibility status to the thread without running a model.
The connector looks at the latest 100 events. The consumer independently
checks the same message before calling its local MCP server. The consumer scans up to 2,000 events from the start. For long threads,
start a new review in a fresh thread. Older or edited events can fail closed. Use a dedicated test thread first.

For a real task first configure the product in Cross-Agent and confirm its
permissions, cost and directory. Construct a **new** review with the exact
task text and its own event ID. Add a local title and confirmed=true, then
pipe it to `node examples/cross-agent.js send workbuddy --live --allow-dir ABSOLUTE_PATH`.
Either product works with either command. Never pipe unreviewed event JSON
into this script. The directory does not sandbox desktop tools. The example
posts only a completion marker, even if the answer includes private data.
Server-side watchers may still react. There is no background polling or
automatic retry. A failed post does not undo a desktop task. Check workspace
history and the native conversation before considering another action.
