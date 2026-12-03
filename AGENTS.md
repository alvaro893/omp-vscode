# AGENTS

This is the single source of truth for `vscode-omp-extension`. It replaces the
previous `README.md`, `NOTES.md`, `omp-vscode-extension.md`, and
`omp-chat/README.md`.

## 1. Project

Runs the **omp** agent harness inside VS Code's native Chat view over the Agent
Client Protocol (ACP). No webview, no VS Code fork.

```text
VS Code Chat view
  ── chatSessionsProvider ──▶  omp-chat/extension.js
  ── NDJSON JSON-RPC ───────▶  omp acp (child process)
  ◀── session/update, request_permission, fs/* ──
```

- Extension id: `omp.chat`
- Main file: `omp-chat/extension.js` — plain CommonJS, no build step
- Manifest: `omp-chat/package.json`
- Icons: `omp-chat/media/pi.png` (extension), `pi-light.svg` /
  `pi-dark.svg` (delegate/session target picker), `pi.svg` (participant,
  session list)
- Harness: `harness.js`
- Remote installer: `setup-remote.sh`, `remote-setup.py`
- Reference typings: `omp-chat/.dts/`

Verified against VS Code 1.147–1.149 and omp 19.1.1/19.2.1 on Windows and two
Linux Remote-SSH hosts.

## 2. Non-negotiable behavior

### Approval cards must not block the chat request

This is the bug that made Allow and Deny appear dead.

VS Code's `sendRequestInternal` does this before invoking the session handler:

```text
if (_pendingRequests.has(sessionResource))
    return { kind: 'rejected', reason: 'Request already in progress' }
```

The workbench treats a confirmation click as an ordinary new chat request. If the
original chat turn is still pending while omp waits on
`session/request_permission`, the click is rejected **before**
`requestHandler` runs. The extension never sees it.

Correct lifecycle:

1. omp raises `session/request_permission`.
2. The extension stores the pending ACP permission and pushes
   `ChatResponseConfirmationPart`.
3. The original chat request **returns**, ending that turn.
4. Allow/Deny arrives as a fresh chat request carrying
   `acceptedConfirmationData` / `rejectedConfirmationData`.
5. The extension resolves the stored ACP permission and resumes the suspended
   ACP prompt from that click request.
6. Remaining omp output streams into the click response.
7. If omp asks again, the click request suspends again and the next click resumes
   it.

Do not change this back to `await`ing the permission inside the original request.
The harness calls `requestHandler` directly and cannot reproduce the workbench's
pending-request gate; always test approval changes in the real VS Code UI.

### Do not advertise unsupported ACP capabilities

`terminal/*` is deliberately not advertised. If omp thinks the client supports
it, omp calls `terminal/create` and the turn hangs forever without a reply.
`fs/read_text_file` and `fs/write_text_file` are implemented.

### One omp session, one writer

Two processes writing the same omp session silently drop turns. `omp: Open in
Terminal` must close the ACP session before launching `omp -r`. Two chat tabs on
one omp session may share the same child; two VS Code windows do not.

## 3. VS Code integration model

`omp.chat` is an extension, so it cannot be a first-class Claude/Codex harness.

- Built-in Claude/Codex/Copilot harnesses live in VS Code core under
  `src/vs/platform/agentHost/node/...` and are registered through internal DI.
  Extensions cannot register there.
- The `openai.chatgpt` extension is granted `chatSessionsProvider` in
  `product.json`; that is the closest external-agent precedent.
- Claude Code's extension uses its own UI, not native chat sessions.
- omp uses the extension-accessible seam: `chatSessionsProvider` + ACP.
- VS Code 1.149 deprecates the Chat Participant API. The extension registers no
  `@omp` participant; omp is reached through the session target and session list.

Consequences:

- Native tool invocation cards are emitted through `ChatToolInvocationPart`
  when the proposed API exposes it; older workbenches fall back to markdown
  tool lines. Command output/diffs still render as markdown/diff fences below
  the card. A native diff editor is not wired yet.
- Inline approvals are possible only through `ChatResponseConfirmationPart`.
  The renderer is binary: the first button reports acceptance, every other
  button reports rejection.
- The session-level `kind: 'permissions'` option group is a policy picker, not a
  per-call prompt.
- `ChatResponseStream` is append-only.

## 4. Required proposed APIs

`package.json` enables:

```json
"enabledApiProposals": [
  "chatSessionsProvider",
  "chatProvider",
  "chatParticipantAdditions"
]
```

Without the grants, VS Code silently drops the `chatSessions` contribution. omp
then never appears in the picker and there is no error.

`chatParticipantAdditions` is what keeps
`acceptedConfirmationData`/`rejectedConfirmationData` from being deleted at the
extension API boundary.

Local install options:

```powershell
code --enable-proposed-api omp.chat
```

or add this to the installation's `product.json`:

```json
"extensionEnabledApiProposals": {
  "omp.chat": [
    "chatSessionsProvider",
    "chatProvider",
    "chatParticipantAdditions"
  ]
}
```

The product.json path is under the VS Code build's commit folder, for example:

```text
%LOCALAPPDATA%\Programs\Microsoft VS Code\<commit>\resources\app\product.json
```

A VS Code update installs a new commit folder and loses the patch. Re-apply it.

## 5. Why a language model provider is required

VS Code calls `getLanguageModelForRequest()` **before** a chat session's
`requestHandler` runs. With no model registered, the Chat view says
**"Language model unavailable"** and the send button stays disabled.

The extension therefore:

- Contributes `languageModelChatProviders` with vendor `omp`.
- Calls `vscode.lm.registerLanguageModelChatProvider('omp', ...)`.
- Sets `requiresCustomModels: true` on the `chatSessions` contribution.
- Gives every model `targetChatSessionType: "omp"` (proposed `chatProvider`).
  Without that field the session picker greys omp out with
  **"No models available"**.

Model selection is forwarded with `session/set_config_option` using config id
`model`. The utility path (`provideLanguageModelChatResponse`) runs a throwaway
ACP session with permissions denied so utility tasks cannot touch the repo.

Known issue: the utility path still calls `session.dispose()` instead of
`session.close()` plus probe cleanup, so it can leave empty omp session files.

## 6. Files and responsibilities

### `omp-chat/extension.js`

Key components, in order:

- `config()` — reads `omp-chat.*` settings. Must include every contributed
  setting; `sessionDir` was previously declared but not read.
- `workspaceCwd()` — returns the absolute first workspace folder (`uri.fsPath`).
  Do not use `asRelativePath(uri, true)` for a process/ACP cwd; it prepends the
  workspace folder name. Multi-root still picks the first folder (known gap).
- `sessionFileIndex()` / `firstUserText()` / `continuationOf()` — read omp's
  session store to name untitled sessions and hide forked ancestors.
- `AcpConnection` — NDJSON JSON-RPC over stdio, pending request map, stderr tail.
- `OmpSession` — one `omp acp` child per omp session. Owns:
  - `start()` / `session/new` / `session/load`
  - `prompt()` / `cancel()`
  - `setConfigOption()`
  - `optionGroup()`
  - `_handlePermission()`
  - `fs/read_text_file`, `fs/write_text_file`
  - `permissionPolicy`: `prompt` | `allow` | `deny`
  - `_permissionSettle`: resolves the currently waiting ACP permission
- `OmpQuery` — shared child for `session/list`.
- `Catalog` — cached model/mode catalog in `globalState` under `omp.catalog`.
  `_fetch()` creates a probe session, closes it, and deletes only the empty file
  it just created.
- `OmpLanguageModelProvider` — model list, token count, utility completion.
- `OmpChatSessionContentProvider` — sessions, history, options, approvals,
  session list, handoff. Important maps:
  - `sessions`: canonical resource key → `OmpSession`
  - `pendingOptions`: resource key → selected mode/permissions
  - `pendingConfirmations`: approval id → `{ resolve, key, turn }`
  - `suspendedTurns`: resource key → turn waiting on a click
  - `titles`, `names`, `nameIndex`, `nameTried`, `chains`
  - `keyAliases`: old resource key → canonical resource key
- `activate()` — registers a default participant descriptor (not a Chat
  Participant), content provider, language model provider, settings webview,
  session item controller, and commands.

### `omp-chat/package.json`

Contributes:

- `chatSessions`: type `omp`, `requiresCustomModels: true`,
  `supportsAutoModel: false`, `canDelegate: false`, file/image attachments.
- `viewsContainers.activitybar`: `omp`; `views.omp`: `omp.settings` webview.
- `languageModelChatProviders`: vendor `omp`.
- Commands: `omp-chat.openInTerminal`, `omp-chat.refreshSessions`.
- Context menu: `chatSessions/item/context` with
  `when: chatSessionType == omp`.
- Settings listed in section 7.

### `harness.js`

Real `omp acp` child plus a stubbed `vscode` API. It verifies:

- model catalog and option groups
- streamed markdown
- inline confirmation cards and approval ids
- suspend/resume on Allow and Deny
- late-click resume
- `permissions=allow` produces no card
- multi-turn continuity
- session list, resume, terminal handoff, return to chat
- usage reporting
- subagent progress throttling
- utility completion path

Run:

```powershell
node harness.js
```

It takes roughly 40-60 seconds. It does **not** exercise the real workbench
pending-request gate or the renderer, so approval changes still need a real UI
test.

### `setup-remote.sh` / `remote-setup.py`

Install the extension and grants on a Remote-SSH host. See section 10.

## 7. Settings

| Key | Default | Purpose |
|---|---|---|
| `omp-chat.path` | `omp` | omp executable |
| `omp-chat.args` | `["acp"]` | omp arguments |
| `omp-chat.profile` | `""` | sets `OMP_PROFILE` |
| `omp-chat.sessionDir` | `""` | session store used only for naming untitled sessions; empty derives `~/.omp[/profile]/agent/sessions` |
| `omp-chat.maxInputTokens` | `128000` | fallback context-window denominator only |
| `omp-chat.maxOutputTokens` | `16000` | fallback output limit and context-bar reserve |
| `omp-chat.showThoughts` | `false` | render `agent_thought_chunk` as a quote block |
| `omp-chat.showToolCalls` | `true` | render tool call lines/output |
| `omp-chat.env` | `{}` | extra environment for the child |

The model catalog reads `omp models --json` once per refresh. It maps each
`selector` (for example `deepseek/deepseek-v4-flash`) to its real
`contextWindow`, `maxTokens`, and image-input capability. Those values override
the two `omp-chat.*Tokens` settings; the settings are only a fallback when the
command fails or a model is missing from the catalog.

The context bar uses `response.usage()`. omp's `inputTokens` is **uncached**
input only; use `totalTokens - outputTokens`, or omp's `usage_update.used` while
the turn runs. `usage_update` carries the real window in `size`.

## 8. Approval and turn lifecycle

### Approval state

- Approval ids are unique: `` `${key}:${nextApprovalId++}` ``.
- The card carries `{ approvalId }` as its `data`.
- `pendingConfirmations` is keyed by approval id, not by session, so overlapping
  permission requests cannot overwrite each other.
- The card is binary: `['Allow for session', 'Deny']`. Allow answers
  `allow_once` for the current call and sets the session policy to `allow`, so
  later tool calls in that chat do not prompt. Deny answers `reject_once`. The
  Permissions picker can restore `Ask each time`, or choose `Always allow` /
  `Always deny` directly.
- `OmpSession._permissionQueue` serializes `session/request_permission`. omp can
  ask for several tools at once; only one prompt may be active. If two arrive
  together, the second waits until the first is answered, then raises its own
  card on the resumed response. Without this queue, the second card has no
  active response stream, is dropped, and omp waits forever.
- `_handlePermission()` waits on `onPermissionRequest`, but the **chat request
  must already have returned** when the card is shown.

### Turn state

A turn stores: resource, key, session, settings, current response stream, token,
response parts, tool status/detail maps, progress timestamps, thoughts, usage,
the prompt promise, suspend signal, render function, permission handler, and
cancel disposer.

Flow:

- `_waitForTurn()` races the ACP prompt against a suspension signal.
- If the prompt finishes first, `_finishTurn()` appends history, emits usage,
  and `_clearTurn()` cleans up.
- If permission is requested first, the card is pushed, `turn.response` is set
  to `null`, the turn is stored in `suspendedTurns`, and the chat handler
  returns.
- A click request finds `pending.turn`, resolves the ACP permission, and
  `_resumeTurn()` attaches the click response and waits again.
- Repeated approvals repeat the same suspend/resume cycle.
- A new normal prompt while an approval is pending denies the old approval and
  clears the suspended turn.
- Turn cleanup denies any still-pending approval so omp cannot wait forever.

### Resource re-keying

New chat sessions start as `omp:new-<milliseconds>`. When omp returns a real
session id:

- `rekey()` records an alias from the old resource key to `omp:<sessionId>` and
  moves `pendingOptions`, `titles`, and `sessionIds`.
- The chat item is **not** swapped while the turn is in flight; it is swapped
  after the turn settles. The card and in-flight request keep using the old
  resource.
- The replacement item sets `legacyResource` so VS Code migrates pin/archive/
  read state.

Do not swap the item at `session/new` time. That was the source of clicks
landing on a session with no pending approval.

## 9. Session list, history, naming, handoff

- `session/list` is filtered by cwd on the omp side. Leave filtering to omp;
  the store can have lowercase drive names.
- `session/list` returns at most 50 sessions per page with `nextCursor`;
  `OmpQuery.list()` follows the cursor until it is exhausted. `limit` is
  ignored.
- Drop sessions with `_meta.messageCount === 0`.
- omp forks a session when another process resumes one that is still held. The
  fork records `continuationOf`/`parentSession` in its first JSON records.
  `_dropContinued()` hides an ancestor only when its successor is in the same
  page.
- ACP sessions are never auto-titled. For untitled sessions, use the first user
  message from the session file (or the first prompt we saw), else the id.
- `session/load` requires the `cwd` to match the session's recorded cwd
  **exactly**, including drive-letter case. Some Windows sessions store
  `c:\Users\…` while the workspace path is `C:\Users\…`; omp then answers
  `Internal error`. Read `cwd` from the session header (`sessionCwd(file)`) and
  pass that to `session/load`. `omp -r` ignores cwd, which is why those sessions
  open in the terminal but fail to import through chat.
- `session/load` replays history as ordinary updates; `buildHistory()` groups
  them into request/response turns.
- Keep a live transcript in `session.history` so a second tab opening an
  already-open session sees it.
- `omp: Open in Terminal`:
  1. `session/close`
  2. delete all tab handles for that session
  3. `omp -r <sessionId>` in a terminal
  4. refresh the session list
- Returning to chat re-attaches by session id and replays terminal additions.
- `omp: Refresh Session List` re-reads `session/list`, but the session-file
  index is cached; new terminal sessions may not be named until it is rebuilt.

## 10. Remote-SSH

`omp.chat` is a workspace extension because it uses `child_process` and `fs`.
Its extension host runs on the remote.

Three things must exist per host:

1. Extension under `~/.vscode-server/extensions/` **and** an
   `extensions.json` registry entry.
2. Proposal grant in the **server's** `product.json` under
   `~/.vscode-server/cli/servers/Stable-<commit>/server/`.
3. `omp` on `PATH` with its own `~/.omp`.

Run:

```bash
./setup-remote.sh <host>
```

It:

- installs/unpacks the VSIX and updates the registry
- applies the proposal grant to every server build
- installs `omp-linux-x64` (or musl) from
  `github.com/can1357/oh-my-pi/releases/latest`
- verifies checksum, grant, registry, and ACP handshake
- backs up edited JSON as `*.bak-omp`

Important:

- `server/bin/code-server --install-extension <vsix>` works over plain SSH;
  `bin/remote-cli/code` refuses.
- A **VSIX install unpacks flat** (`package.json` at folder root). A gallery
  install nests under `extension/`. A registry entry pointing at a flat folder
  without a root manifest makes VS Code drop the extension silently.
- Choose the server CLI by the `version` in its `product.json`; hosts keep old
  server dirs.
- The remote extension host does not capture `console.log`.
- `onChatSession:omp` may fire before the remote extension host exists. Keep
  `onStartupFinished` in `activationEvents`.
- A VS Code update creates a new `Stable-<commit>` server dir and loses the
  grant; re-run the script.
- Still untested: WSL, Dev Containers, and a host whose `~/.omp` points at a
  gateway the laptop cannot reach.

## 11. ACP facts (omp 19.x)

- Framing is **newline-delimited JSON**, not LSP `Content-Length`.
- Client flow: `initialize` → `session/new` or `session/load` →
  `session/prompt`.
- `session/set_config_option { sessionId, configId, value }` switches `model`
  and `mode`; the response returns refreshed `configOptions`.
- `session/cancel` is a notification.
- `session/close` releases a session; it does **not** delete its JSONL file.
- `session/list { cwd }` returns sessions for that cwd, including terminal ones.
- `session/load { sessionId, cwd, mcpServers }` replays history as
  `session/update` notifications.
- Update kinds observed: `agent_thought_chunk`, `agent_message_chunk`,
  `tool_call`, `tool_call_update`, `usage_update`, `session_info_update`.
- `tool_call_update` re-sends the full accumulated `content` array. Buffer per
  `toolCallId`, drop adjacent duplicates, write once at terminal status.
- Permission options: `allow_once`, `allow_always`, `reject_once`,
  `reject_always`; outcome is `selected` + `optionId`, or `cancelled`.
- `usage_update` is `{ size, used }`.
- Subagents stream as one `tool_call` plus `tool_call_update` entries carrying
  `rawOutput.details.progress[]`. Emit at most one progress line per tool per
  2 seconds.
- Session store: `~/.omp[/profile]/agent/sessions/<sanitized-cwd>/<ts>_<uuid>.jsonl`.
  TUI and ACP share it. Concurrent writers cause omp to fork the session; a
  simultaneous writer's turn can be silently dropped.
- `--mode=rpc` can drive a resumed session non-interactively; `omp -r
  <id-prefix>` resumes in the TUI.

## 12. Install and development

Build the VSIX:

```powershell
cd omp-chat
npx --yes @vscode/vsce package --allow-missing-repository --skip-license
cd ..
```

Install:

```powershell
code --install-extension omp-chat/chat-0.1.0.vsix
code --enable-proposed-api omp.chat
```

If `product.json` is patched, the flag is not needed, but a full restart is.

Development host:

```powershell
code --extensionDevelopmentPath="$PWD/omp-chat" `
     --enable-proposed-api omp.chat `
     --user-data-dir="$PWD/.probe-profile" `
     "$PWD"
```

An installed extension runs the copy under
`~/.vscode/extensions/omp.chat-0.1.0/`, **not** the repo. After changing
`extension.js`, repackage and reinstall, then **Developer: Reload Window**.

## 13. Verification checklist

After changing runtime code:

1. `node harness.js` — must pass.
2. Repackage and reinstall if testing in the real UI.
3. Reload the VS Code window.
4. Test one real approval:
   - card appears
   - chat spinner stops while waiting
   - Allow resumes the turn and renders output
   - Deny resumes with `✗ failed`
5. Check `Help > Toggle Developer Tools` or the extension host log for errors.
6. For session changes, test open/resume/handoff, including a session whose
   JSONL header has a lowercase drive (for example `c:\Users\…`).

Never claim the real approval path works from the harness alone; the harness
bypasses VS Code's `_pendingRequests` gate.

## 14. Known gaps

- `omp-chat.sessionDir` is now read, but the session-file index is built once
  per window and can go stale after terminal-created sessions.
- Closing a chat tab does not dispose its ACP child immediately; children stay
  alive until the extension host shuts down. Long-lived tabs can keep sessions
  held and cause omp to fork on concurrent resume.
- Multi-root workspaces use the first folder for cwd.
- `@omp` as a normal-chat participant was removed for VS Code 1.149. Use the
  omp session target or session list; the deprecated participant warning is gone.
- Terminal command building uses `shellArgument()` and `sendText`, which is
  fragile for paths/profiles containing shell metacharacters. Prefer
  `createTerminal({ shellArgs })`.
- If `omp models --json` fails, model image capability falls back to `false`
  while the session contribution still advertises image attachments.
- Native tool cards are used when `ChatToolInvocationPart` is available, with a
  markdown fallback. File edits are still fenced `diff` blocks with `-`/`+`
  lines; `ChatResponseMultiDiffPart` is not wired yet. That native diff view is
  the largest remaining parity gap.
- The `chatSessions/item/context` menu's `chatSessionType == omp` key is
  unverified in the live UI; the palette path works.
- Model refresh while the picker is open needs a reopen.
- No terminal capability by design.

## 15. Remaining parity work

Ordered by impact. Do not mark these done without a real-UI check.

1. **Native diff view** — use `ChatResponseMultiDiffPart` for file edits. Keep
   the `diff` fence as a fallback if the native part does not render.
2. **Per-tab ACP disposal** — release a session's child when its tab closes, or
   add an idle eviction policy. Until then, concurrent opens can fork sessions.
3. **Structured attachments** — send images/file references as ACP content
   parts instead of appending paths to the prompt text.
4. **Multi-root cwd** — choose the active editor's workspace folder or ask the
   user; do not silently use the first folder.
5. **Supported `@omp` replacement** — if a direct chat entry is needed, use an
   agent plugin/MCP server or extension tools; do not restore the deprecated
   Chat Participant API.
6. **Terminal handoff** — use `createTerminal({ shellPath, shellArgs })`
   instead of `shellArgument()` + `sendText()`.
7. **Session-name index** — invalidate/reload it on refresh and after terminal
   handoff so new sessions get names immediately.
8. **Token counting** — replace `chars / 4` with a real tokenizer or an omp
   token-count command when available.
9. **Image capability floor** — when `omp models --json` fails, avoid
   advertising image attachments the model may not accept.

## 16. Public repo hygiene

- Do not commit `deleted-sessions.json`, `*.vsix`, `__pycache__/`,
  `.probe-profile/`, harness logs, or any `~/.omp` model config/API keys.
  `.gitignore` covers these.
- `publisher` in `omp-chat/package.json` is `omp`; change it to the Marketplace
  publisher id that actually owns the extension before publishing.
- Add `repository`, `homepage`, and `bugs` URLs before publishing; `vsce` warns
  when they are absent.
- `omp-chat/media/pi.png` is the Marketplace icon; `pi-light.svg` /
  `pi-dark.svg` are used by the delegate/session target picker, and `pi.svg` by
  the participant and session list.
- The VSIX is built on demand, not stored in the repo. `setup-remote.sh` expects
  `omp-chat/chat-0.1.0.vsix` to exist before it runs.
