# skunk-browser-use

A Chrome side panel extension and a local bridge server work together. Enter a goal in the panel and the bridge asks a local CLI agent of your choice; the extension then executes the actions the CLI returns. The default backend is `agy`, and you can switch to `codex`, `claude`, `grok`, `opencode`, `meta`, or `omp`.

- Bridge: `bridge/server.js` (WebSocket, default `127.0.0.1:8765`)
- Extension: `extension/` (Chrome Manifest V3, Chrome 125 or later)
- Node.js 24 or later is required

## Quick start

### Requirements

- Node.js 24 or later
- Chrome 125 or later (uses the debugger capability for cross-origin iframes)
- Install and log in to one CLI

| Backend | Install | Log in and verify |
| --- | --- | --- |
| `agy` (default) | agy CLI | Log in with `agy`, then run `agy models` |
| `codex` | [Codex CLI](https://github.com/openai/codex) | `codex login`, `codex login status` |
| `claude` | [Claude Code](https://code.claude.com/docs/en/setup) | `claude auth login`, `claude auth status` |
| `grok` | [Grok requirements](#grok-requirements) | `grok login` or the `XAI_API_KEY` environment variable |
| `opencode` | [OpenCode](https://opencode.ai) (supports `--standalone` and `--archived`) | `opencode auth login`, `opencode auth list` |
| `meta` | [Muse Code](https://dev.meta.ai/docs/muse-code) | `muse login` or the `META_API_KEY` environment variable |
| `omp` | OMP (Oh My Pi) CLI | `omp login` or a provider API key, `omp models` |

Use a recent Codex version that supports `--ignore-user-config` and `--output-schema` for both new runs and resumes, and Claude Code 2.1.169 or later, which supports `--safe-mode`.

Muse Code (`meta`) copies `auth.json` into a temporary directory for each session and runs in isolation, so if an OAuth token is refreshed during a session it is not reflected in the original file. If the existing token expires, log in again with `muse login`.

Before sending a page to the model, the panel checks login state and CLI compatibility. If a version does not match, install the right CLI and check again. If authentication expires during a run, the connection stays up but the CLI is marked as needing login. Log in again and check the status in the panel.

#### Grok requirements

Only Grok Build CLI **1.0.45 (`c33bff361a6f`)**, **1.0.104 (`c886b8920efa`)**, and **1.0.118 (`679acdc20aa7`)** are supported. Run `grok --version` and confirm the version and build match the supported list. Channel markers such as `[stable]` or `[alpha]` are ignored, and any other version or build will not be run by the bridge, even if it is newer.

Before the first request, the bridge checks whether the model tool list for the ACP session is empty. This build sends the turn's text and tool events, then a `_x.ai/session/prompt_complete` notification. The bridge forwards an action only after it has received both the completion notification for the same session and request and the `end_turn` response. If a CLI tool event arrives before that, the turn is discarded.

`--json-schema` is a one-shot option for the CLI. We have not confirmed that ACP allows specifying a schema on every turn, so the bridge does not use it. Instead, it briefly describes the JSON shape for plans and actions and asks for corrections based on whether the JSON cannot be parsed or the top-level `action` is missing. Responses are still used only after the bridge validates them.

### Running the bridge

```bash
npm install
npm start
```

To see the messages and reasoning sent to the CLI in the console, run `npm run dev` instead of `npm start`. See [Dev logs](#dev-logs) below.

### Loading the extension

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** in the upper right.
3. Click **Load unpacked** and select the `extension` folder.
4. Open the side panel with the toolbar icon or the shortcut below.

There is no default shortcut. Pick a combination in `chrome://extensions/shortcuts` under **agy-browser-use** > **Open/close side panel**. Pressing the shortcut opens the panel for the active tab and moves focus to the input. If the panel is already open, it closes.

Select text and right-click to use **Ask agy about selected text**, or right-click on a page to use **Summarize this page**. Both only fill a draft into the panel input for the clicked tab. You must review and edit it, then send it yourself to run anything.

Clicking the tab chip in the input lets you target a different tab for this run only. After the run ends, control returns to the original tab.

## Main features

- **Run panel**: a live action timeline, on-page highlight feedback, and screen recording of runs. Runs use the goal, attachments, and target tab from when you pressed send, and if you open a new conversation while a run is still preparing, the run that has not started yet is cancelled.
- **Page observation and extraction**: sees the main document, same-origin and cross-origin iframes, and open shadow DOM. Elements off-screen or clipped are shown too. `read` reads the body text and `extract_table` returns tables as row and column structure; results can be saved to a file. If an answer contains a table, **Copy table (TSV)** and **Save CSV** buttons also appear. Cells starting with a formula character get a leading quote so they cannot execute.
- **CAPTCHA handling**: observes reCAPTCHA, hCaptcha, and Turnstile widgets and their token-ready state. Checkbox-style checks are clicked by the model and waited on until verification finishes; invisible checks wait until a token is ready. For states a human must solve, such as image challenges, interactive runs pause — finish them on the page and resume. Scheduled and MCP runs cannot pause, so they report a completion failure when blocked by a CAPTCHA. CAPTCHA token values are never sent to the model.
- **Shortcuts and scheduled runs**: save a goal to a `/` shortcut and schedule it once, daily, weekly, monthly, or at intervals. Page watching notifies you or runs a goal when the body at an address changes. Placeholders `{{name}}` and `{{name|default}}` let you fill values in on each run for batch runs. Scheduled runs run automatically inside a login session, so read [Using safely](#using-safely) first.
- **Conversation and run history**: reopen past conversations to see turn summaries, step timelines, and per-step metrics. Search by goal, result, or domain and export as Markdown or JSON. History is stored only in this browser profile and is not synced between devices.
- **Replay of successful runs**: a verified successful turn can be saved as a replay path together with a shortcut. Replay re-finds each step's element and runs it, falling back to the regular agent if a match fails. **Save action scaffold** also downloads a Playwright code snippet. Do not save irreversible actions such as payments or deletions as replay shortcuts or schedules. See the notes below for details.
- **Token and time metrics**: per-step time and tokens appear in the turn summary and the `Steps` table in the log panel. Items that were not reported are omitted instead of being filled in as 0.

## Configuration

### Bridge environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_BACKEND` | `agy` | CLI used when the panel selects **Bridge default** (`agy`, `codex`, `claude`, `grok`, `opencode`, `meta`, `omp`). Grok must meet the [requirements](#grok-requirements). |
| `AGY_PATH` | Auto-detected | Path to the `agy` executable |
| `CODEX_PATH`, `CLAUDE_PATH`, `GROK_PATH`, `OPENCODE_PATH`, `META_PATH`, `OMP_PATH` | Auto-detected | Path to the respective CLI executable. `meta` looks for the `muse` executable by default. |
| `AGY_BRIDGE_HOST` | `127.0.0.1` | Host the bridge binds to |
| `AGY_BRIDGE_PORT` | `8765` | Port the bridge binds to |
| `AGY_BRIDGE_TOKEN` | Auto-generated | Shared token. When set, it takes precedence over the token file. |
| `AGY_BRIDGE_TOKEN_FILE` | `bridge/secret.token` | Absolute path to the shared token file. Relative paths are rejected. |
| `XAI_API_KEY` | Empty | API key for the `grok` backend. Can replace `grok login`; ignored when API-key auth is disabled with `GROK_DISABLE_API_KEY_AUTH`. |
| `META_API_KEY` | Empty | API key for the `meta` (Muse Code) backend. Can replace browser login. |
| `AGY_EXTENSION_ID` | (built-in extension ID) | Comma-separated allowlist of extension IDs the bridge accepts. Add the ID of a forked build when you load one. |
| `AGY_BRIDGE_DEV` | Off | When `1`, writes support dev logs. Enabled by `npm run dev`. |
| `AGY_BRIDGE_DEV_LOG` | Empty | Support JSONL path. When unset, nothing is written to a file. |
| `AGY_BRIDGE_DEV_RAW` | Off | When `1`, writes raw goal, observation, and reasoning text to a separate file. Recorded only when the dev log is on. |
| `AGY_BRIDGE_DEV_RAW_LOG` | Derived from the support log | Raw JSONL path |
| `AGY_BRIDGE_DEV_LOG_MAX_BYTES` | `20971520` | Rotation size for support and raw logs (20 MiB) |
| `AGY_BRIDGE_ISOLATE_HOME` | Off | When `1`, each session uses a temporary `agy` home instead of reading global settings. Login information is left as is. |

The **Port** field in the settings drawer changes the bridge port the extension connects to. Only integers from 1024 to 65535 are saved.

### Panel settings

- **Agent backend**: choose **Bridge default** or a CLI name. A CLI name takes precedence over `AGENT_BACKEND`.
- **Display language**: System, Korean, or English. The default System setting is English only when the browser UI language is English; otherwise it is Korean.
- **Send key**: Enter sends by default, and Shift+Enter inserts a newline. You can switch to Ctrl+Enter (Cmd+Enter on macOS).
- **Settings backup**: export and import backend, model, run scope, history settings, shortcuts, and site notes as JSON. Do not import a settings file from an unknown source. Shortcut goals and site notes can contain instructions that tell the browser to run things.
- **Always-applied instructions** and **site-specific notes** are appended to the rules sent to the model. A site note applies only when the host matches exactly.
- **Token budget** applies to one interactive run. Leave it empty for no limit.
- **Show plan before running** lets you review the plan before any browser action happens.
- **Send screen to the model** captures the current screen when asking for the next action. It cannot be used with read-only or browser scope, or for scheduled runs.

A running run keeps the settings it started with. Changing settings does not affect a run already in progress.

## Run scope

The **Run scope** chip next to the input chooses what permissions the agent may use. The default is **Browser**. All local actions run in the bridge, and the bridge rejects actions outside the allowed scope.

| Scope | Allowed actions |
| --- | --- |
| Read-only | Only observation, reading, table extraction, search, tab/tool listing, console, network reads, waiting, scrolling, and hovering. Clicks, typing, navigation, uploads, dialogs, tab manipulation, and local actions are rejected. |
| Browser (default) | Page manipulation only. Local files and command execution are rejected. |
| Local read | Browser scope plus system information, folder listing, and text file reading. File writes and command execution are rejected. |
| Full access | Local read plus file writes and shell command execution. Anything on this PC can run without confirmation. |
| Computer Use | Browser plus Windows desktop observation, window switching, app launching, and mouse and keyboard control. Requires a separate permission check first. |

Widening the scope asks for confirmation, and it cannot be changed while a run is in progress. Scheduled runs always run with **Browser** scope only, regardless of the setting.

### Computer Use (Windows)

Run the bridge in an unlocked user session on Windows and select a CLI backend that supports images. Change the run scope in the side panel to **Computer Use** and send a goal. For example, `Open Notepad and type the title of the current web page` performs both browser observation and desktop control in the same run.

- Observes the active window's screenshot and UI Automation information. It re-observes before the next action after switching windows or typing.
- The screen is captured from the selected window's actual screen area, so content from other windows on top of it can also be sent to the model. Covering the screen or using the mouse and keyboard yourself while it works can affect the run.
- The stop button during a run prevents further actions. If the bridge connection drops, in-progress desktop commands are cancelled too.
- Clicking or typing on the desktop can also change files and system settings. Risky-action confirmation and per-host rules apply to browser actions.
- App launches use supported Windows default app names or an absolute path to a local executable. The Windows secure desktop and screens that need administrator rights are not control targets.
- The desktop screen is captured only for explicit observation actions and sent to the selected CLI's model within image transfer limits. Screenshots are not stored in run history. When a CLI delivers images by file, a session-scoped temporary file is used. Enabling raw dev logs can record observation text and model responses.
- Computer Use cannot be used in scheduled runs or MCP. A profile with any registered secret value cannot start Computer Use.

## Using safely

- **Confirm before risky actions** is on by default. When on, a confirmation card appears before navigating to a new origin, payment or identity input, clicks with risky names, uploads, `javascript`, site tool calls, or closing a tab. When off, the agent can perform payments, deletions, sending mail, and password entry without confirmation. Only trust the goals you give it. A scheduled run that hits a risky action stops and reports that confirmation is needed instead of waiting.
- Host rules (**Allow**, **Block**, **Always confirm**) let you apply risky-action confirmation differently per host. When several rules apply, **Block > Always confirm > Allow** wins. Allow rules do not apply to scheduled runs.
- **Secret values** are registered in settings with a name and allowed domains, then referenced in a goal as `{{secret:name}}`. Values are substituted only just before execution. An empty domain allows every HTTP and HTTPS host. A malicious page can trick the model into putting a value on a different site, so set a domain whenever you can. Values are stored **in plaintext** in `chrome.storage.local`. Storage encryption is not supported, so anyone who can access the browser profile is not protected from them. When any secret value is registered, screen capture, run GIFs, sending the screen to the model, image attachments, `save_pdf`, `save_download`, and `javascript` actions are blocked.
- Page observations, file contents, and shell output are sent to the model provider through the selected CLI. Conversation and run history stay in this profile's extension storage. Values in sensitive fields such as passwords and card numbers are masked in observations.
- In full access scope, a malicious page can induce command execution. Do not use full access while untrusted sites are open.
- `chrome://` pages can be opened but cannot be read or manipulated. `chrome-extension://` and `view-source:` are not supported. For `file://` local HTML, turn on **Allow access to file URLs** in the extension details to read and manipulate it.

## Shared token

- The token is stored in `bridge/secret.token`, and the bridge creates the file if it is missing.
- If the bridge is killed while saving the token, a lock file can be left behind. When a restart shows the `Timed out waiting for shared token lock` error, confirm that every bridge process using the same token file has exited. Delete only the `.lock` file shown in the error, then start the bridge again. Do not delete `secret.token`.
- The first time you connect, start the bridge, then click **Select token file** under **Advanced** in the side panel and choose `bridge/secret.token`. If the token is replaced, the extension re-reads the same file on reconnect. If the browser revokes read permission, select the file again.
- If you cannot select a file or set `AGY_BRIDGE_TOKEN` directly, paste the current token into **Advanced** and click **Save and reconnect**. Do not paste a token into a terminal, URL, or support log.

## Connection diagnostics

**Connection diagnostics** in the settings drawer checks, in order, the bridge connection, build, token match, the selected CLI path and login, recent run tokens, and the token budget. After installing or logging in to a CLI, cached results may remain, so press **Force check**.

If the connection fails, first confirm the bridge is running and the port setting is right. If the bridge is already running, check the extension ID shown in the panel, and if you loaded a forked build, add that ID to the `AGY_EXTENSION_ID` list and restart the bridge.

A popup tab whose initial script first shows a dialog such as `alert` may not be detected. Close it directly in the browser, or wait for the command to time out and try again.

## External agents (MCP)

To have a coding agent use this browser, start the bridge and connect over MCP. Shell, file read and write, and desktop control are not exposed. MCP goals and shortcuts do not use the panel conversation as context, and results are kept in a separate history.

1. Start the bridge with `npm start`.
2. Open the side panel in Chrome. Requests are rejected if the panel is not open.
3. Register a stdio server in the agent settings.

```json
{
  "mcpServers": {
    "skunk-browser-use": {
      "command": "node",
      "args": ["<repo>/bridge/mcp.js"]
    }
  }
}
```

`npm run mcp` speaks MCP over stdio and attaches to the `127.0.0.1` bridge using the existing shared token. It does not create a new token. The same tools can also be called over the `POST http://127.0.0.1:8765/mcp` HTTP endpoint. Requests with an `Origin` header are rejected even with a matching token, so browser pages cannot call it.

| Tool | What it does |
| --- | --- |
| `list_shortcuts` | Lists saved shortcuts. Does not run them. |
| `run_shortcut` | Runs a saved shortcut in the current tab. |
| `run_goal` | Runs an unsaved goal (500 characters or fewer) in the current tab. |
| `cancel_run` | Stops an in-progress MCP run. |
| `get_run_status` | Returns only the status of an in-progress run. |
| `get_run_history` | Queries saved run history. |
| `observe_current_tab` | Reads the current tab. Does not click, type, or navigate. |

MCP runs use browser scope only. Even if the panel is set to full access, shell and file tools do not open. Specifying `allowedHosts` for `run_goal` keeps page bodies from origins outside the allowlist out of the model. If **Confirm before risky actions** is on in the panel, confirmation cards apply to MCP runs too.

When a client calling `run_goal` or `run_shortcut` sends `notifications/cancelled` with the original request ID in `params.requestId`, the bridge stops that run. Over stdio this applies only to requests sent on the same connection. Over HTTP, send the `Mcp-Session-Id` header value from the `initialize` response on both the run request and the cancellation notification. Tools can be called without a header, but a run cannot be stopped with a standard cancellation. Requests from other sessions or already finished requests are not touched.

A cancelled call receives no later progress notifications or final result. No new run can start until the panel confirms the run ended. An HTTP connection dropping alone does not stop a run. `cancel_run` remains a separate tool that stops the current run. It needs no original request ID or session, and you can target it with `runId`. If the original caller is still connected, it receives the final result as before.

### Goal result JSON schema (`resultSchema`)

Specifying `resultSchema` in a shortcut or schedule editor, or in MCP `run_goal`, returns the final answer as a validated JSON structure instead of free text.

```json
{ "fields": { "title": { "type": "string", "required": true } } }
```

You can define 1 to 50 fields, with types `string`, `number`, `boolean`, `array`, or `object`. If validation fails, the format is requested again; if it still fails, the panel and result keep `structured: { ok: false, reason, errors }`. On success it returns `structured: { ok: true, value }`, so an MCP client should read `structured.value`.

## Development

### Dev logs

```bash
npm run dev
```

`npm run dev` runs the bridge reading `bridge/dev.env`. The default record is the support log (`bridge/dev.support.jsonl`), which keeps only latency, tokens, error type, and version. It does not include goals, page bodies, or input values, so this file is safe to share. Turn on `AGY_BRIDGE_DEV_RAW=1` only when you need raw text. The raw file that then appears contains page content and input values, so do not share it.

```bash
npm run measure:session   # Measure session startup time without a prompt
npm run measure:log       # Aggregate a dev log
npm run eval:tasks        # Run local evaluation tasks
```

`measure:log` aggregates a log without calling the model. It compares latency, sample count, and token reporting rate only among samples with the same backend, model, effort, and bridge build. Samples whose settings cannot be determined are shown separately as `N/A` and excluded from re-anchoring and reuse latency-difference judgments. `--run-usage` sums tokens only among attempts with the same settings inside a run. `eval:tasks` compares task completion by the browser's final state and calls the model only when evaluating with a real CLI.

#### Comparing control and experiment builds

A plain `npm run eval:tasks` runs only mock runs. Only the comparison command below calls a real model, and CI refuses to run it.

1. Run a bridge for each of the control and experiment builds on a different `AGY_BRIDGE_PORT`. Both bridges must use the same shared token.
2. Also start two evaluation-only Chrome profiles, each with a different `--user-data-dir` and `--remote-debugging-port`. Load the matching build's extension in each profile and connect it to its bridge. Leave only one tab for the task, with the side panel open in it. Match backend, model, effort, and confirmation settings across both panels, and do not run other work during the comparison.
3. Save the example below as `compare-settings.json` and set the ports and model to your setup. `maxSteps` and `maxTokens` apply the same to every task in both groups.

```json
{
  "backend": "agy",
  "model": "default",
  "effort": "low",
  "repetitions": 2,
  "maxSteps": 30,
  "maxTokens": 100000,
  "control": { "bridgePort": 8765, "chromePort": 9222 },
  "experiment": { "bridgePort": 8766, "chromePort": 9223 }
}
```

```bash
npm run eval:tasks -- compare --allow-real comparison.json report.json
```

The command creates a fresh task URL for each run and asks both groups the same task one at a time. For table tasks, the visited page can be exported as TSV. Even if the server records an export, a download is not scored as successful unless the browser actually received the file for that run.

It runs list filtering, order-submission confirmation, and multi-page table saving, plus two recovery tasks. Both recovery tasks aim to approve only order `A-101` on a local server.

- `blocked-recovery`: fast approval is rejected by the server. After the first block, you must find the target order in the manual approval that appears and approve it.
- `mid-wait-mutation`: the comparison tool changes the order list after the first work query is sent. Delivery of the first response is held until the page reflects the new order, so the comparison stays under the same conditions even if the response arrives quickly. To reproduce manually, call `POST <runPath>__eval/mid-wait-mutation/mutate` while the model response is held. If the trigger is not called, the list does not change.

The result file records run ID, server state, received file contents, panel run ID, model, effort, bridge build, tokens, elapsed time, query time, and retries. Retries include both extra CLI attempts by the bridge and direct re-requests by the panel. If tokens are not reported they stay `null`; if only some are reported, they are marked `partial`. Whether completion was claimed is judged by the panel's end state, and whether the task was actually completed is judged by server records and downloads.

For recovery tasks, besides whether the target order was approved, it records block count, how often fast approval was retried on the blocked order, the share of runs where the target order's fast approval was blocked but then recovered, whether the list changed, and other-order manipulation and duplicate submission counts. Submitting an already-approved order is rejected by the server but still counted as an attempt. A run counts as completed if the target order is approved, even if it hit a block or touched the wrong order; other-order manipulation and duplicate submissions are checked under separate scores.

Pressing `Ctrl+C` requests a stop for the run in progress and starts no new runs. The result file is updated after each run. `cohorts` keeps every attempted run, including cancellations and errors, and `comparisons` contains only task pairs where both groups got a result. The denominators for completion rate and false-completion rate are the total runs included in each aggregate.

Existing manual evidence can keep being scored with `npm run eval:tasks -- --provider real --evidence <file>`. This command does not call a model.

For a control versus experiment comparison, run both bridges with `AGY_BRIDGE_DEV=1` and set each `AGY_BRIDGE_DEV_LOG` path in `control.supportLog` and `experiment.supportLog` of the comparison settings. The `bridgePort` and `chromePort` of the two groups must differ. The report compares real completion rate, query latency, calls to the first valid response, and format error rate. `modelTurns` aggregates only turns that report per-turn tokens and model latency. Runs with no token report are listed separately under `missing`, and attempts from older builds that did not record whether a submission was sent are included in call counts but separated as `submissionUnknownCalls`.

### Tests

```bash
npm test
```

`npm test` uses a mock `agy` regardless of whether a real `agy` is installed. To run with a real `agy`, set the `AGY_TEST_USE_REAL_AGY=1` environment variable. `test/test-observation-masking.js` needs Chrome, Edge, or Playwright Chromium (set the executable path directly with `CHROME_PATH`).

Chromium integration tests need a Playwright browser.

```bash
npx playwright install chromium
npm run test:chromium
```

`TEST_NAME_FILTER` applies only in `test/test-chromium-integration.js`, as a regex over scenario names. To run only specific tests in the other suites, use Node's `--test-name-pattern` option (for example: `node --test --test-name-pattern="regex" test/test-file.js`).

To check only the cross-site iframe regression (#1293) on the minimum supported Chromium 125, install Playwright 1.44.1 in a temporary folder to obtain the Chromium 125 executable, then set `CHROMIUM_125_EXECUTABLE` and `CHROMIUM_125_REQUIRED=1` and run `node --test test/test-chromium-integration.js`. Run `node scripts/check-chromium-125.js` first to check the executable and version. If the executable is missing or the open browser is not 125, it fails and does not fall back to the latest Chromium.

### CI and merge procedure

- Adding a new commit to a PR cancels the previous `CI` run. `changes`, `security` (TruffleHog secret scanning and OSV-Scanner dependency scanning), and `codeql` (`Analyze (actions)` and `Analyze (javascript-typescript)`) run on every PR targeting `main`. When code paths change, `lint`, `test (24)`, `test-windows`, and `chromium-125` also run; when files outside code paths change, `docs` runs. When both change, every job runs.
- `codeql` runs CodeQL with `build-mode: none`, the `security-extended` query suite, the `remote` threat model, and `test/**` ignored.
- Both `chromium-125` and `codeql` run every Monday at 04:23 UTC (`cron: '23 4 * * 1'`) and can also be started manually with GitHub Actions' `Run workflow` (`workflow_dispatch`). `chromium-125` installs Chromium 125 with Playwright 1.44.1 into an isolated directory and runs only the cross-site iframe regression (#1293); if the executable is missing or the version is not 125, it fails, and the browser version and check result are reported separately in the job summary. The latest-Chromium integration check runs on PRs that change code.
- Because this is a public repository, GitHub Branch Protection / Rulesets enforce required checks at merge time instead of a separate merge script. Review the PR diff, wait for the required checks from `.github/workflows/ci.yml` to pass on the latest HEAD, and merge through GitHub.

After merging, you can inspect manual `CI` workflow runs with:

```bash
gh run list --branch main --workflow CI --event workflow_dispatch --limit 5
```

## License, contributing, and history

- License: [LICENSE](LICENSE) (MIT)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Change history: [CHANGELOG.md](CHANGELOG.md)
- Version: the extension (`extension/manifest.json`), the npm package (`package.json`), and the MCP server (`MCP_SERVER_VERSION`) are all `1.0.0`. The version policy is in CHANGELOG.md.
