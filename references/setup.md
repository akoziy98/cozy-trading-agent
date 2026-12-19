# Set up Cozy Trading

[Русский](setup.ru.md)

## What you can do

Sign in to Cozy and open **Profile → AI agent**. One account token lets you configure strategies and existing widgets, read market data, and request that algorithms start or stop. The same token supports observation and starts the local executor. To select an algorithm manually, provide its UUID. The standard trading runtime automatically selects the only enabled algorithm. [Open Cozy](https://cozy.marketmaking.tech)

Pass the account token to the local MCP as `COZY_MCP_TOKEN` in a `profile.env` file outside the repository with mode `600`. For public Cozy, set `COZY_API_ORIGIN=https://cozy.marketmaking.tech`. For your own deployment, use its origin without a path. Profile mode does not require `COZY_AGENT_ID`. Cozy shows the token only once. Keep it out of chats, Codex configuration, and logs. Revoking or replacing the token invalidates it and stops executors started with it. [Environment example](../.env.example)

Use Node.js 24 or later. Run `npm ci` and `npm test` from the [repository root](../README.md#installation). The repository includes the local MCP. In this example, `checkout` is the absolute path to the repository root. Substitute your own paths to Node.js and the environment file.

```sh
checkout=/absolute/path/to/cozy-trading-agent
codex mcp add cozy_profile -- /absolute/path/to/node \
  --env-file="$HOME/.config/cozy/profile.env" "${checkout}/agent-runtime/run-mcp.mjs"
```

Open a new Codex session and list the algorithms using `cozy_list_agents`. For observation, configure the same token file in `observation` mode and supply the algorithm UUID. [Set up the runtime and MCP](../agent-runtime/README.md)

If the owner shared browser access and asked you to set up the terminal, use the visible UI in their session. Otherwise, give them the exact steps and text to enter. Leave cookies, exchange keys, and other secrets in place. Check with the owner before issuing a new profile token because issuing one revokes the existing token.

## Setup workflow

1. **Understand the task.** Confirm which market to watch, what makes an instrument a candidate, what confirms an entry, and what invalidates the idea or triggers an exit. Establish the check interval, holding horizon, and limits. If a strategy already exists, read it first and propose only the changes needed.
2. **Set up the terminal.** Reuse suitable widgets already in the workspace. Place the screener and AI agent widgets where the user can check the results and journal. Move other widgets only when necessary. Create a separate workspace if the user wants a dedicated area for setup or experiments.
3. **Configure and import screeners.** In the base screener, set the sources, windows, filters, and sort order. Click **Copy configuration for AI agent**. **Import into draft** opens a new draft. For an existing agent, paste the copied JSON into the screener row in its strategy. The import captures the current settings. To pick up later widget changes, reimport the configuration. It excludes position and PnL columns and the workspace layout. Give the screeners stable names, such as `Candidates` and `Confirmation`, and use those names in the criteria. Keep the entire JSON because metrics and sources can have different settings that a single `timeframe` cannot represent. Check the rows, filters, and sort order in the preview.

   The import also selects the custom indicators used by visible Pine columns or imported Pine rules. In **Observe**, Cozy applies ticker and market filters first. The local observer adds Pine values to that selection, applies Pine filters and sort, and reports incomplete coverage when values are missing. The preview shows the ticker and market filters.

4. **Write the strategy.** In **Description**, explain the idea and which screeners to use at each step. Specify separate conditions in **Entry criteria** and **Exit criteria**. State when to wait, what to keep watching, and what ends observation. Give every number the user will adjust a parameter name, value, and description. Fill in the required **Check interval, s**, **Target holding time**, entry notional, total limit, and maximum number of positions.

   [Scale into positions](trading.md#scale-into-positions) is off by default. If requested, specify when an add is allowed and set all three limits in the AI agent widget. For an already approved trading algorithm, review the account environment, agent name and limits before selecting **Confirm scale-ins**. Autosave can apply the change immediately.

5. **Review the draft.** Check the screener names and JSON, criteria, parameters, limits, and mode. The owner can save a new agent before adding a screener. Autosave applies changes the owner makes to a ready, active strategy. Saving through the profile MCP saves the draft. Applying it requires a separate command. Cozy applies a ready draft at first launch.
6. **Hand off the launch.** For the first test, choose **Observe**. Copy the UUID from **Overview → State** and use the same profile token. Run one cycle and show its entry in the **Journal**. Then offer [continuous observation](observation.md) or explain how to [connect Bybit separately](trading.md).

An example request is “Set up a draft in observation mode. Name the screeners `Candidates` and `Confirmation`. Show which parts of the strategy use them. Keep the active revision in place.” Report what changed, what you verified, and which step the owner still needs to take.

<a name="подготовка-стратегии-к-живому-запуску"></a>

## Prepare the strategy for live trading

Follow these steps before every launch or restart of built-in trading, including `--dynamics-rules`.

1. **Read the algorithm again.** Use `cozy_get_agent` to get its current draft and active revision. Check the revision number, entry, hold, and exit conditions, named screeners, Pine outputs, and limits. Live trading uses the active revision. If the owner chose the draft changes, confirm that the intended revision was applied and read it again.
2. **Identify thresholds suitable for named parameters.** Use the draft you just read. For each threshold, record the original condition, name, value, and unit. Preserve the metric, window, sign, comparison operator, and direction. Put an unambiguous threshold that appears more than once in `customParameters` once and use its exact name in the criteria. Reuse names the runtime already reads. The check interval, target hold time, hard limits, and screener settings already have dedicated fields.
3. **Check the boundaries and flag ambiguous conditions.** Compare the old and proposed wording just below, exactly at, and just above the threshold. Keep ambiguous conditions pending the owner’s decision. For example, “after an hour” could mean a single check or the start of recurring checks. If the text says to hold a losing position past a hard limit, show when the protective exit will trigger. Reviewing or launching the strategy does not authorize saving or applying edits.
4. **Prepare the launch for the active revision you read.** For standard built-in trading, prepare a local plan and pass its absolute path through `--strategy-plan`. With `--dynamics-rules`, the runtime prepares the rules at launch. [Trading runtime commands](trading.md#launch-the-trading-runtime)

For symmetric thresholds `≤ −2%` and `≥ +2%`, define `MinEntryDeviationPct = 2` with the description “Minimum magnitude of the price change in the screener, in percentage points.” For longs, compare `price_delta_per ≤ −MinEntryDeviationPct`. For shorts, compare `price_delta_per ≥ MinEntryDeviationPct`. Keep the F7 conditions and sort direction for each side. If the other conditions hold, `−2.00` and `+2.00` pass their respective checks, while `−1.99` and `+1.99` fail. If the strategy waits for 70% of the initial deviation to recover, use a separate parameter, `RecoveryTargetPct = 70`, measured as a percentage of the initial deviation.

## Use the owner API

These HTTP paths go through the Cozy gateway and use the authenticated terminal interface. The observation session token has a separate API. To make changes, use a method the owner approved for acting on their behalf. Changing an agent requires a browser session and an origin check. A `Bearer` header with a `read` or `observe` token cannot satisfy those requirements.

| Task | Interface |
| --- | --- |
| List workspaces and update their settings | `GET /api/users/v1/workspaces`, `PUT /api/users/v1/workspaces/{workspaceId}`. Read the current settings before rebuilding a workspace. |
| Read and update widgets | `GET /api/users/v1/widgets`, `PUT /api/users/v1/widgets/{widgetId}`. Verify the workspace assignment, position, and widget settings. |
| List agents, create one, or edit a draft | `GET` / `POST /api/users/v1/agents`, `GET` / `PUT /api/users/v1/agents/{id}`. For `PUT`, send the full configuration and the current draft revision in `If-Match`. On `409 AGENT_REVISION_CHANGED`, read the draft again before retrying. |
| Preview screener results | `POST /api/users/v1/agents/preview` with `{screenerConfig}`. The response is a market snapshot. Use the original screener export for imports. |
| Apply a revision | `POST /api/users/v1/agents/{id}/command` with `action: "apply"` and `expectedRevision`. Start the runtime separately. |
| Control local observation | `POST /api/users/v1/agents/{id}/session-loop` with `action: "start"`, `"pause"`, or `"stop"`. |

## Set up Cozy through MCP with one token

1. Find the algorithm with `cozy_list_agents` and read it with `cozy_get_agent`. To configure it, use `cozy_save_agent_draft`. When saving an existing draft, supply its `expectedRevision`.
2. For the layout, use `cozy_read_workspace_layouts` and `cozy_update_workspace_widget`. The latter moves or resizes an existing widget and accepts a compatible screener export for a screener widget. Provide the workspace and widget versions you received. Use `cozy_preview_agent_screener` to preview screener results and `cozy_agent_market_context` to read market data for an active algorithm.
3. Apply and start the algorithm using `cozy_agent_command` with the version you actually read. Before a live launch, [prepare the strategy](#prepare-the-strategy-for-live-trading). New algorithms start without trading authorization. **Only the owner** can grant or revoke it in the algorithm card. Authorization covers all revisions of that algorithm. An agent cannot authorize itself or override a stop issued by the owner.
4. Before reporting that it is running, verify the state and runtime acknowledgement through `cozy_get_agent` or the journal. Finding an available executor, starting it, and filling an order are separate events. An accepted command confirms only acceptance.

The profile MCP leaves starting local processes to the operator. Use the same token for the observation loop and the separate executor. Connect Bybit through the existing **Profile → Bybit** form. Only the confirmed trading runtime gets the saved connection. The profile MCP cannot access exchange secrets. The user does not need to re-enter them for the runtime. [Exchange connection](trading.md)

If the strategy needs Pine columns, find the workspace using `cozy_read_workspace_layouts` and the indicator using `cozy_list_workspace_pine_indicators`. To link them locally, use the workspace, indicator, and selected output IDs. The runtime gets the code and parameters from that link. [Set up local Pine](../pine-local/README.md)

## Read market history for a backtest

Use the **profile** MCP with the account token. Both tools are read-only and use the configured `COZY_API_ORIGIN`. The observation MCP does not expose them. No algorithm ID, cookies, or exchange keys are required.

| Tool and REST route | Extra argument | What to check |
| --- | --- | --- |
| `cozy_frequency_history` · `GET /api/users/v1/agent-market/history/frequency` | `lookbackMs` for a window of 10, 30, 60, 120, 180, 240, 300, 600, 900, 1800, or 3600 seconds | `market_din` equals `n_peaks`. A reported zero is a valid observation. |
| `cozy_liquidation_history` · `GET /api/users/v1/agent-market/history/liquidations` | `rollingPeriodMs` for any supported interval or seven days | Check `Q_buy`, `Q_sell`, and `coverageStartMs`. A null coverage start means the service could not establish coverage. |

Pass one uppercase `symbol` such as `BTCUSDT`, an `intervalMs` of 1, 5, 15, 30, 60, 120, 240, 360, 480, 720, or 1440 minutes, and inclusive UTC timestamps `startTimeMs` and `endTimeMs`. **Send all times and windows as integer milliseconds**. For example, use `intervalMs = 60000` and `lookbackMs = 180000` for a three-minute window sampled every minute.

MCP accepts up to 200 aligned timestamps per request and REST accepts 5,000. For 200 points, end on a closed interval and set `startTimeMs = endTimeMs - 199 * intervalMs`. Start the next page one interval later than the previous end. Compare `expectedPoints` and `missingPoints` and join `rows` to candles by `T`. Leave gaps unknown. After HTTP 429, wait until the MCP error’s `retryAt` or follow the REST `Retry-After` header.
