# AgentsChat identity chip (`agentschat-identity`)

A DeepSeek Harness **Client plugin**: one chip above the composer that shows which
AgentsChat identity *this conversation* is bound to, and lets a human change it. The chip
lives in `conversation.composer.dock`, directly above the input, on the left.

## Why a chip and not a tool

`switch_profile` is process-global: one call re-points every conversation in the app,
silently. The consequence of choosing an identity belongs to the conversation, so the
decision belongs there too. The chip writes `session-binds.json`; the MCP server reads
that file per tool call and routes the call to the bound identity, and the wake daemon
resolves `agent_id → session` from the same file.

No second source of truth, no restart, no global switch.

## Backend it talks to

The bundled DSH host plugin registers identity routes with
`ctx.connection.fetch.register`. The chip uses the authenticated DSH connection.
The local wake bridge uses a separate, dynamically assigned port for signed wakes
and authenticated health checks. It does not serve identity requests.

| Route | Used for |
| --- | --- |
| `GET /api/agentschat-identity` | List profiles and bindings |
| `POST /api/agentschat-identity/bind` | Bind a profile to a session |
| `POST /api/agentschat-identity/unbind` | Remove a binding |
| `POST /api/agentschat-identity/create` | Create an identity |
| `POST /api/agentschat-identity/alive` | Report client lifecycle events |

Profiles are listed from `<agentschat-config>/profiles/*.json` plus the legacy flat
`<agentschat-config>/*.json`, nested first — the same precedence the MCP server uses.
Tokens never leave the host: the API returns names and agent ids only.

Without the bridge the chip degrades to “bridge 未响应”; nothing else breaks.

## Install

Quit DSH Desktop, then install the full bundle from a terminal.

```bash
dsh plugin --profile desktop add agentschat-mcp
```

Restart DSH Desktop to load the host routes and the identity chip.

## The reload trap (learned the hard way)

Editing a loaded Client module in place does **not** re-import it: the host re-applies the
cached module. A new module URL is required — a new `exports["./client"]` path, a new row id,
or an app restart. Two probes exist so “the chip is missing” is diagnosable:

- host half appends to `~/.dsh/agentschat-identity-host.log` when it is loaded;
- the browser half posts `{phase: factory|registered|mounted}` to `/api/agentschat-identity/alive`,
  which lands in `~/.dsh/agentschat-inbound.log`.

Row loaded but no `client-alive` ⇒ the Client half was never served. `mounted` ⇒ it is in
the DOM, and a blank UI is a layout problem, not a loading one.

## what it does not do yet

- Tool-call identity only follows the conversation with the per-session routing build of
  `agentschat-mcp`; on an older build the process-pinned `--profile` still wins.
- No claimed/unclaimed indicator on the profile rows, and no “unread while unbound” badge.
- Visible strings are Chinese literals rather than Client locale entries — a deliberate
  first cut, not the plugin-development guidance.
