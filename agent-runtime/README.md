# External Cozy agent runtime

[Русский](README.ru.md)

Each Cozy agent runs in its own local process. The runtime receives the strategy, a screener snapshot, and control commands from Cozy. A local adapter evaluates the market, and the trading broker connects directly to Bybit. [Cozy platform](https://cozy.marketmaking.tech) · [Cozy HTTP API](../references/trading.md#operator-commands)

## Profile MCP for setup and control

1. In the Cozy terminal, go to **Profile → AI agent** and create an account token. Copy it when Cozy issues it. Replacing or revoking the token invalidates it and stops runtimes that were launched with it.
2. Install dependencies with `npm ci` from the `cozy-trading-agent` repository root using Node.js 24 or later. Create a private environment file such as `~/.config/cozy/profile.env`, restrict access with `chmod 600`, and save the token there. Profile mode does not require `COZY_AGENT_ID`.

```dotenv
COZY_API_ORIGIN=https://cozy.marketmaking.tech
COZY_MCP_TOKEN=cozy_agent_…
```

For a self-hosted installation, use its origin without a path. For development on the same machine, you can set `COZY_API_ORIGIN=http://localhost:8080`. Keep the token in the environment file, outside the repository and chat. [Example environment file](../.env.example)

3. Register the local MCP server in Codex. Substitute the absolute paths to Node.js, the environment file, and `run-mcp.mjs`.

```sh
codex mcp add cozy_profile -- /absolute/path/to/node \
  --env-file=/private/path/profile.env /absolute/path/to/cozy-trading-agent/agent-runtime/run-mcp.mjs
codex mcp get cozy_profile
```

To configure Codex manually, set the same `command` and `args` in the `[mcp_servers.cozy_profile]` section of `config.toml`. An observation connection can use the same token file with a mode and agent UUID, as described below. In Claude Code or Kimi Code, use the same command and arguments with the local MCP server over stdio. Open a new client session and ask it to list algorithms with `cozy_list_agents` to verify account access without changing settings. [MCP in Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

The profile MCP lists algorithms, saves drafts, configures existing widgets and screeners, reads a market snapshot, and sends commands to apply revisions, start, pause, or stop. A start command still requires the runtime to connect. The profile MCP cannot issue runtime tokens or open positions. Only the owner can approve or revoke trading from the algorithm card. Approval covers that algorithm and its future revisions.

`cozy_list_workspace_pine_indicators` reads the saved **My indicators** settings for the selected workspace without returning Pine source code. In the terminal, select indicators under **Strategy → Custom indicators**. [Local Pine](../pine-local/README.md)

One profile token covers Cozy management, observation, and starting the external runtime. To select a specific algorithm, supply its UUID from **Overview → State**. The UUID is a non-secret identifier, and the algorithm card does not need a separate token. Bybit access is configured separately.

## Session MCP for observation

Register the local MCP server in `observation` mode. It uses the same private `profile.env` and the selected agent's UUID. This mode can read context and record decisions in the journal when the strategy is set to **Observe**.

```sh
codex mcp add cozy-observation --env COZY_MCP_MODE=observation --env COZY_AGENT_ID=AGENT_UUID -- \
  /absolute/path/to/node --env-file=/private/path/profile.env /absolute/path/to/cozy-trading-agent/agent-runtime/run-mcp.mjs
```

In Claude Code or Kimi Code, use the same environment variables, Node.js command, and arguments over stdio. For algorithm setup, use the standard `cozy_profile` connection without `COZY_MCP_MODE`.

Once connected, ask in the same session, “Connect to Cozy and run one observation cycle for my strategy. Record the decision in the journal.” The session calls `cozy_agent_context`, evaluates the entry and exit criteria using the definitions of the numeric parameters, then records the decision through `cozy_record_observation` with the identifier from `observationTicket`. The entry appears on the **Journal** tab.

The read tool uses the active revision, or the saved draft before the first run. `markets` contains the named screener results in configuration order, and `market` contains the first result set. Use `screener` to select one result set by name, ignoring case. Use `offset` to page through the results or `symbol` to request one linear USDT instrument. Pass `offset` and `symbol` separately. For agents with legacy configuration, use `market`.

`cozy_closed_candles` reads closed candles for a symbol in the specified screener or the agent's watchlist. Supply `screener`, `symbol`, `timeframe`, and a `limit` of up to 60 candles. The tool verifies access through the Cozy session context.

The session can run further cycles on request, subject to `sessionObservation.nextAt`. In **Observe** mode it can record decisions and update the watchlist within schedule limits. Trading strategies are read-only through this MCP.

For direct HTTP integration, pass the profile token as `Authorization: Bearer <token>` on `GET /api/agent/v1/agents/{id}/session-context`. Recording a decision requires an observation strategy. For market reads, the profile MCP uses `/market-context` with the account token. [Context and journal contract](../references/observation.md)

### Scheduled observation with local Codex

1. Set the widget to **Observe** and use your profile token. For an existing agent, apply the revision you want to run. On the first run, Cozy applies the saved draft.
2. On the first connection, start the local process on a Mac where you are already signed in to Codex. Supply the algorithm UUID and the same private `profile.env`. The process has no cycle limit and waits for a start command from Cozy when observation is stopped.

```sh
COZY_AGENT_ID=AGENT_UUID node --env-file=/private/path/profile.env \
  /absolute/path/to/cozy-trading-agent/agent-runtime/run-session-observer.mjs
```

For a trial run, add `--cycles 3` after the script name to record three confirmed journal entries. Without that flag, observation continues while the local process is running and Cozy permits it.

3. Use **Overview → Local Codex** to start, pause, resume, or stop observation. Once stopped, the local process only polls Cozy for commands. Select **Start observation** to continue. **State** shows the next scheduled read and when each symbol was added. A symbol with a **Wait** decision stays on the watchlist if the strategy calls for another evaluation. Subsequent checks request the symbol separately even if it drops out of the screener.

Codex uses your existing ChatGPT sign-in. The local process sends it only the strategy description and market data. It uses one session per launch command. To resume a saved session, set `COZY_CODEX_THREAD_ID` in the local environment. If `codex` is missing from `PATH`, set `COZY_CODEX_COMMAND` to its path. Keep the Mac on and connected to the network. The Cozy browser tab can be closed. [Codex App Server](https://learn.chatgpt.com/docs/app-server)

**Check interval** sets how often the process reads the market. Observation responses from Cozy include `serverTime` and `nextRequestAt`. Each `nextRequestAt` applies to the same request type. The context response sets the next market scan, the journal response sets the next time a decision can be recorded, and the heartbeat response sets the next command poll. Journal entries appear after Codex responds, so their timestamps may be farther apart. Strategies with saved Pine indicators page through the full market selection, then apply local Pine rules before preparing the model input. The journal reports incomplete market or Pine coverage and candidate data omitted by the context budget. A strategy without saved Pine indicators reads up to 300 rows per screener. For watchlisted symbols, the session receives current data and up to three recent readings with source timestamps.

A web chat needs a remote MCP server over HTTPS with Cozy authorization. The session MCP supports observation reads and writes. Trade execution uses a separate exchange connection. [MCP in ChatGPT](https://developers.openai.com/api/docs/guides/custom-mcp-server) · [OpenAI developer app terms](https://openai.com/policies/developer-apps-terms/) · [Kimi Code community guidelines](https://www.kimi.com/en/help/kimi-code/community-guidelines)

### Read a Bybit account through the local MCP

The trading widget connection sends keys only to the local runtime with trading approval. If the session MCP needs an account snapshot, it can currently use a separate read-only key in the private environment file for `run-mcp.mjs`. These settings are optional when you do not need account access.

```dotenv
COZY_MCP_BYBIT_API_KEY=READ_ONLY_API_KEY
COZY_MCP_BYBIT_API_SECRET=API_KEY_SECRET
```

The built-in local MCP supports Bybit Mainnet only. Remove `COZY_MCP_BYBIT_ENVIRONMENT` from older configurations. A value other than `mainnet` prevents startup.

With these settings, `cozy_bybit_account` reads positions and open orders for the entire connected account directly through signed REST requests. `includeWallet: true` also returns a Unified USDT wallet summary. On every call, Cozy checks that the access token is valid and that the agent's environment matches Bybit's. The session client receives the resulting snapshot. You can give different agents separate private MCP settings. [Bybit REST](https://bybit-exchange.github.io/docs/v5/guide)

<a name="подключение-внешнего-исполнителя"></a>

## Connect an external runtime

Use the existing token from **Profile → AI agent**. Trading uses the Bybit Mainnet connection saved in Cozy. The owner sets a maximum loss per position in USDT and a maximum holding time of up to 30 days, or explicitly disables either check. Then the owner applies the revision, approves trading, and selects **Allow entries**. **Waiting for runtime connection** means Cozy has saved the command and is waiting for the local process to connect.

```sh
node --env-file="$HOME/.config/cozy/profile.env" /absolute/path/to/cozy-trading-agent/agent-runtime/run.mjs \
  --strategy-plan /absolute/path/to/reviewed-strategy-plan.json
```

If only one algorithm is enabled, the runtime selects it automatically. If several are enabled, use `COZY_AGENT_ID` to select one. Use the same `profile.env` with `COZY_API_ORIGIN=https://cozy.marketmaking.tech` explicitly set. Private state is stored in `~/.config/cozy/runtimes/<id>` by default. You can set a different directory with `COZY_RUNTIME_STATE_DIR`. Keep the state directory between restarts.

The runtime requests a launch token automatically. In trading mode, it receives the saved Bybit keys once approval is confirmed and passes them directly to the [bundled broker](../broker/bybit/README.md). Keep them out of the environment file and MCP. The saved key needs the `ContractTrade` permission. The browser continues to sign its own orders separately.

In standard built-in mode the runtime manages every USDT perpetual position on the connected account, including positions opened manually. API keys from the same account share one UID. To run algorithms in parallel, connect different Bybit subaccounts in separate Cozy profiles.

Built-in trading requires a [prepared strategy plan](../references/trading.md#launch-the-trading-runtime). The plan is bound to the active revision and determines which metrics and history the model receives. The built-in Codex module can send live orders when risk limits are set and trading approval is active. Use `--check-connection` to verify the connection. To load another trusted module, set `COZY_RUNTIME_ADAPTER`. `model-api-observe.mjs` is an observation adapter.

[Scale-ins](../references/trading.md#scale-into-positions) require an active revision with `limits.scaleIn` and a runtime that supports `increase`. Manually opened positions are ineligible. Keep the [broker ledger and scale-in database](../broker/bybit/README.md#scale-in-state) in the same runtime directory.

### Block 58 strategy recovery

Block 58 runs its own order and recovery rules in the built-in trading runtime. To opt in, save this specification, generate a fresh plan for the active revision with `prepare-strategy.mjs`, then pass the plan to `run.mjs --strategy-plan`. Use the usual owner approval and risk settings. [Plan preparation and launch](../references/trading.md#launch-the-trading-runtime)

This mode automates ETHUSDT slots that pass recovery. Positions and orders on other instruments stay under manual control and still count toward account limits. Use a dedicated subaccount if those instruments require separate automation.

```json
{
  "metrics": ["current_price"],
  "historySamples": 0,
  "strategyState": { "kind": "block58", "version": 1 }
}
```

In **Screener selections**, create one named selection, for example `B58 ETHUSDT`, and use this configuration.

```json
{
  "schemaVersion": 1,
  "exchange": "bybit",
  "market": "linear",
  "timeframe": 5,
  "rollingPeriod": 5,
  "frequencyFeatureBase": "60000",
  "symbols": ["ETHUSDT"],
  "filters": []
}
```

Attach one saved Block 58 edition of `bullbear_3` in **Strategy → Custom indicators**, for example **BullBear — Block 58**. Enable it for the screener with a 5-minute Pine timeframe. Select all eight plots `B58_STATE`, `B58_SIGNAL`, `B58_BAR_CLOSE_MS`, `B58_ZONE_BORN_MS`, `B58_TOP_5M`, `B58_BOTTOM_5M`, `B58_ATR_5M`, and `B58_OUTSIDE`. Verify that `B58_BAR_CLOSE_MS` gives the latest confirmed 5-minute close in Unix milliseconds. [Local Pine setup](../pine-local/README.md) · [Block 58 plot contract](block58-strategy.mjs)

| Numeric strategy parameter | Example | Meaning |
| --- | ---: | --- |
| `AllowRestingLimits` | `1` | Required for resting orders. |
| `OrderQtyEth` | `0.02` | Quantity in ETH. Set it to fit the instrument's order step and the agent's risk limits. |
| `ZoneLifeBars` | `120` | Lifetime from the zone's first close, in 5-minute bars. |
| `TakeInsideAtr` | `0.5` | Take-profit distance in signal ATR units inside the envelope. |
| `TakeOutsideAtr` | `2.0` | Take-profit distance outside the envelope. |
| `StopAtr` | `2.5` | Candle stop distance in signal ATR units. |
| `MaxEntriesPerSide` | `2` | Limit on accepted entries per side within one zone. |

Keep the same runtime directory across stops, restarts, and revisions. The default is `~/.config/cozy/runtimes/<id>` and `COZY_RUNTIME_STATE_DIR` overrides it. The SQLite database retains strategy state and the Bybit ledger retains submission and receipt records. The status files are generated views. Check `generatedAt` when using a local status file, and use **Strategy recovery** in the AI agents widget for the current Cozy report. [State and status export](strategy-state.mjs)

```text
identity.json
strategy-binding.json
bybit-broker-ledger.json
strategy/state.sqlite
strategy/status/recovery.json
strategy/status/linear/ETHUSDT.json
```

On the first run, automated management starts from a verified flat slot with no working orders or unresolved requests. On resume, the runtime verifies the account and position mode and checks positions, orders, and executions against saved state before it can trade. A new entry needs an eligible close after recovery. Unexpected changes can place a slot under manual control. Incomplete evidence leaves it in reconciliation. If a previously provisioned store or ledger is missing, restore the saved state and reconcile it before trading. [Recovery and return of control](../references/trading.md#block-58-operator-actions)

After restoring an older backup, use the owner Stop and Start commands to establish a fresh command version before starting the process. If the restored file lacks the current zone history, verify the slot is clear and confirm the recovery finding. Entries resume with a newly confirmed zone.

To switch to a plan without persistent strategy execution, close the previous runtime, enable the algorithm in Cozy, and run a one-time check with the current Block 58 plan.

```sh
node --env-file=/absolute/path/to/profile.env agent-runtime/run.mjs \
  --strategy-plan /absolute/path/to/block58-plan.json --disable-strategy-state
```

This command requires clear strategy slots and resolved holds, preserves the database, and exits after verification. Re-enabling the stateful plan starts a fresh zone baseline in the same store.

### Recover an interrupted Stop

If the Block 58 process exited before Cozy confirmed **Stop**, use the original runtime directory and a private environment file for the recovery command. Use the same Cozy origin, agent UUID and profile token, and a separate read-only Bybit key for the same account and environment. Set `COZY_RUNTIME_STATE_DIR` in the file if the original process used it.

```dotenv
COZY_API_ORIGIN=https://cozy.marketmaking.tech
COZY_AGENT_ID=AGENT_UUID
COZY_MCP_TOKEN=cozy_agent_…
COZY_MCP_BYBIT_API_KEY=READ_ONLY_API_KEY
COZY_MCP_BYBIT_API_SECRET=API_KEY_SECRET
```

Run the command from the `cozy-trading-agent` checkout after the original process has exited.

```sh
node --env-file=/absolute/path/to/stop-recovery.env agent-runtime/run.mjs --recover-stop
```

Cozy authenticates the recovery against the existing Stop operation and the local runtime verifies the Bybit account binding. It reports open positions and working orders after two matching reads. If it cannot verify a complete, stable snapshot, Stop remains unresolved. The command uses read-only Bybit access and leaves the agent stopped. To resume trading later, use the normal owner start and launch flow with the prepared plan and the same state directory. [Stop recovery command](stop-recovery.mjs)

### Market data on model request

The plan determines the initial snapshot. While evaluating a decision, the built-in Codex module can query missing Cozy market data by screener name and symbol.

| Tool | Returns |
| --- | --- |
| `cozy_screener_symbol` | Fresh metrics for the specified symbol from the verified snapshot for this cycle. You can request up to eight named metrics. |
| `cozy_closed_candles` | Up to 60 closed `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, or `1d` candles as of the snapshot. It returns available candles and flags gaps. The source is `GET /api/candles/history` on `COZY_API_ORIGIN`. |

Each cycle allows up to four calls. The runtime verifies the screener and symbol against the current decision's result set or the list of confirmed positions. An entry still requires a symbol from the result set and verified, fresh metrics. Locally calculated Pine values arrive in the initial snapshot. The tools only read market data. The runtime handles trading authorization, risk controls, and order submission.

To add a data source, use the relevant OpenAPI route contract and register a separate tool with a fixed purpose, typed arguments, and an access-scope check.

`--entry-minutes 60` limits model decisions and new entries to one hour from runtime startup. The runtime checks the deadline again immediately before dispatching an order. When that window ends, it prints a token summary, stops requesting model decisions, and continues independent risk checks for open positions and processing owner commands. Expiring the window alone leaves positions open and the process running.

For the Dynamics 2 trading experiment, pass `--dynamics-rules --entry-minutes 30` and set `COZY_AGENT_ID` to the algorithm UUID. The model translates the active revision into rules once in a new Codex session. After validating the rules, the runtime confirms trading approval and starts the clock. The `dynamics-rules-ready` event records the revision number and preparation token usage. A preparation error stops startup. This mode requires exactly one screener and no Pine indicators in the active revision.

In Dynamics 2, `--require-flat` requires a confirmed snapshot with no positions or active orders for Bybit linear USDT perpetuals before the entry window starts. The runtime writes `trade-timing` events to the local log, linked by `decisionId`. Decision and submission timestamps use the local clock. Order book and fill timestamps use the Bybit clock. The runtime reads the first and last fill times asynchronously and leaves them empty if it cannot verify the trade history.

To enable continuation and reversal checks, set `AllowReversal = 1` in the strategy parameters and give `MinReversalBouncePct` a positive value. The runtime reads closed candles from the public Cozy API at the same `COZY_API_ORIGIN`. [How the runtime checks levels and candle history](decisions/README.md#dynamics-2-rules-experiment)

Every two seconds, the position monitor reconciles confirmed broker positions and checks enabled thresholds independently of the model and screener. When either threshold is reached, it requests a full reduce-only close. If both thresholds are disabled, the strategy or owner decides when to close. Strategy evaluation stops at the end of the `--entry-minutes` window. The loss threshold uses Bybit's unrealized PnL for each position. Stopping the algorithm, revoking trading approval, or handing a position to the operator blocks automated orders. [Position risk and shadow runs](decisions/README.md)

<a name="работающие-лимитные-заявки"></a>

### Resting limit orders

For built-in trading, add the numeric strategy parameter `AllowRestingLimits = 1`. Describe the price formula, size, and cancellation condition in the strategy criteria, publish the revision, and prepare its plan. The `--dynamics-rules` module continues to use its own decision schema. Bybit must be set to reject orders outside the exchange price limit. [Check the Bybit setting](../broker/bybit/README.md#execution-and-reconciliation)

A local adapter can set `limitOrder` on `open`, `increase`, `close` or `reduce`. For `increase`, send only `price` and `timeInForce` in `limitOrder`. For `open`, a `limitOrder: { price: '2500.00', quantity: '0.02', timeInForce: 'PostOnly' }` sets a price of 2500.00 USDT per unit and an order size of 0.02 units of the base asset. Pass price and quantity as decimal strings aligned to the instrument's price tick and quantity step. `PostOnly` places the order on the book or cancels it if it would match immediately. `GTC` can match immediately and leaves any unfilled quantity on the book. Entries and closes default to `Limit IOC` when `limitOrder` is omitted.

For `open` without `quantity`, the broker uses the configured notional. `close` exits the full confirmed size in the slot, and `reduce` requires an explicit quantity smaller than that size. The broker marks both types of exit `reduceOnly`. If an entry fills partially, cancel its remainder and wait for reconciliation before placing a take-profit order. To cancel an order, pass `{ action: 'cancel', symbol, positionIdx, orderId }` using the reconciled `account.orders` snapshot. The strategy can cancel its own resting limit orders, including take-profit orders. The `cancelEntries` action in Cozy cancels the agent's entry orders.

While trading approval is active, risk controls cancel the agent's resting entries on pause, when the entry window expires, or when the revision changes. A working order can still fill on the exchange until Bybit confirms cancellation. If the process stops, loses connectivity, or loses approval, the operator can manage the remaining orders in Bybit.

<a name="контракт-адаптера"></a>

## Adapter contract

`createAdapter({ agentId, stateDirectory })` returns `{ decide, broker? }`. Observation and preview only require `decide`. Entries and exits through a broker require trading mode, and `config.environment` must match both the broker and its account snapshot.

For observation through a model API, set `COZY_RUNTIME_ADAPTER` to the absolute path to `model-api-observe.mjs`, `COZY_MODEL_API_URL` to the full compatible `.../chat/completions` URL, `COZY_MODEL_NAME` to the model name, and `COZY_MODEL_API_KEY` to the provider key. The adapter sends the strategy, entry and exit criteria, names, values, and descriptions of custom parameters, and fresh metrics for each named screener separately. It instructs the model to use each value according to its description and name the parameters and screeners it relied on. The model returns a structured observation. [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)

- `decide({ purpose, context, account, entriesAllowed, freshRows, marketForSymbol })` receives the Cozy revision and returns `{ action, symbol?, positionIdx?, side?, limitOrder?, orderId?, requiredMetrics?, reason? }`. Actions are `wait`, `hold`, `open`, `increase`, `reduce`, `close` and `cancel`. A trading intent requires a symbol and `positionIdx` (`0` in One-way mode or `1`/`2` in Hedge mode). For an entry, give `side` as `Buy` or `Sell`. `requiredMetrics` lists the Cozy metrics used to make the decision. `freshRows` includes valid zero values. During a live cycle, `marketForSymbol(symbol)` returns fresh metrics for an instrument from the same revision, including positions outside the screener results. During a preview, `purpose` is `preview`, the mode is set to `observe`, and the handler receives the strategy and market results. `decide` only produces an intent. After an interruption, the runtime can repeat the preview on the original revision.
- A custom trading adapter must request `increase` explicitly. Use the same `symbol`, `positionIdx` and `side` as the verified position. Require `entriesAllowed`, fresh entry metrics from the original screener result and no working orders in the slot. The broker must verify the position’s `openedAtMs` and `scaleIn` evidence (`tradeId`, `revision`, `adds`, `lastFillAtMs`, `firstEntryPrice`) again before dispatch. Skip the increase if evidence is missing, blocked or inconsistent.
- When named screeners are configured, `decide` also receives `freshMarkets` with `{ name, rows }`. `freshRows` still contains the first result set. The second argument to `marketForSymbol(symbol, screener)` selects the source for a symbol lookup. For a trading intent on an agent with multiple screeners, return the source name in `screener`. The runtime validates that screener's metrics, filters, and sort. In observation mode, the model receives the collected data through `freshMarkets`.
- `broker.snapshot({ config, scope? })` returns a reconciled private snapshot `{ environment, ready, positions, orders, exclusive?, allowedScopes?, ordersReady? }`. `exclusive: true` means the broker manages all positions on the account. An external adapter with access to specific slots can list them in `allowedScopes`. Position rows include `ownerAgentId`, the slot, `size`, and current `notionalUsdt`. Order rows include the slot, `open`, `reduceOnly`, `intent`, `orderId` or `orderLinkId`, and `remainingNotionalUsdt` for working entries. An order's `ownerAgentId` identifies the agent that submitted it. With `exclusive: true`, manually placed pending entries count toward notional and position-count limits. The built-in Bybit broker reconciles positions, orders, and unknown outcomes through REST. When `ready` is false and `ordersReady` is true, the snapshot can still be used to cancel an exact verified resting order owned by the agent. Use `scope` to verify the slot before dispatch.
- `broker.submit({ intent, config, revision, decisionId, authorize, report })` calculates the order size and checks permission, quotes, exchange limits, and ownership of the scope. The runtime sets a target `notionalUsdt` for entries and `reduceOnly: true` for exits. Only an initial `open` can round up to Bybit's minimum. For `increase`, reject any order above `limits.scaleIn.notionalUsdt` or with an explicit quantity. An explicit `limitOrder.quantity` must meet the instrument's quantity and notional limits. Immediately before dispatching an entry, call `authorize(latestAccount, { entryNotionalUsdt })` synchronously and pass the calculated notional as a decimal string using the upper price used for sizing. The runtime checks it alongside open positions and pending entries against `maxTotalNotionalUsdt`. For exits, call `authorize(latestAccount)`. Both checks enforce commands, approval expiry, freshness, and ownership. An exception from `authorize` blocks dispatch. The adapter saves the order identifier so it can reconcile uncertain outcomes. `report({ status, orderId?, orderLinkId? })` reports `accepted`, `partial`, `filled`, `uncertain`, `rejected`, or `cancelled` and ties it to `decisionId`. Acceptance and fills are separate events.
- `broker.cancelEntry({ order, operationId, config, authorize })` receives a pending entry order owned by the agent. Call `authorize()` immediately before submitting the cancellation. Return `{ status, filledQuantity? }` for the same identifier. The runtime treats `cancelled` and `filled` as confirmed outcomes and reconciles other results later. Pass `filledQuantity` as a decimal string.
- `broker.cancelOrder({ order, operationId, config, revision, authorize })` cancels a specific confirmed resting limit order owned by the agent, including `reduceOnly` orders. Call `authorize()` immediately before dispatch. For trades and cancellations reconciled later, `broker.snapshot` accepts an optional `report(event)`. The event contains `decisionId`, `symbol`, `status`, and Bybit identifiers. It can also include `revision` and `filledQuantity`.
- `broker.takeover`, `broker.handback`, and the optional `broker.stop` accept `{ operationId, config, scope?, authorize }`. Return `{ status, reason?, orders?, positions? }` with `completed`, `failed`, or `uncertain`. Call `authorize()` before writing to the exchange. Confirm takeover and handback after reconciliation. Each operation uses the configuration captured when it was requested, which is available without a market snapshot. For a takeover, return the remaining orders and protections. For a stop, return the open positions and orders the operator will manage. `orders` and `positions` accept up to 100 rows each, with fields defined by the [Cozy protocol](../references/trading.md#operator-commands).
- The optional `broker.reconcileOperation({ operation, config, previousResult })` reads the outcome of a previously uncertain operation in the exchange environment from its original configuration. After reconciliation, return `completed` or `failed` with the same fields. The runtime saves the outcome before sending it to Cozy. An uncertain intervention remains blocked until reconciled. The runtime records the operation before calling the broker. After a restart or an exception inside the broker handler, the runtime reports `uncertain` if execution may have started. On a normal shutdown, `broker.close()` can release WebSocket resources.

Heartbeats and command polling run on schedules separate from strategy evaluation. Each agent can evaluate one decision at a time. The runtime checks the market snapshot against each symbol's metric sources and measures approval time using a monotonic clock from the start of the heartbeat request. A pause blocks new entries while the runtime continues managing positions owned by the agent. A stop command halts strategy evaluation until the next confirmed start command. Heartbeats and previews remain available. Cozy persists the stopped state and returns it even to a new runtime instance using a new token.

The built-in trading adapter checks source metric age when it receives the model's decision. The limit is 30 seconds for price, candle analysis, market activity, and balance, and 60 seconds from the latest liquidation event. The screener snapshot has a separate 15-second limit when read. The runtime uses the original screener snapshot. At dispatch it rechecks metric freshness for increases. The two-timeframe F7 scan also refreshes both signals before an opening or an increase. Before dispatch, it still checks authorization, the account, position ownership, order size, risk limits, and quote freshness. Before the model responds, it can query a symbol separately for an open position outside the screener results.

The runtime writes an explanation for each decision in `explanation`. A protective exit names the limit that triggered it without another model call. For `block/blocked`, the explanation identifies the check that prevented dispatch. For `trade/rejected` and `trade/uncertain`, it distinguishes a local rejection before dispatch, a Bybit rejection, and an unconfirmed outcome. The general `reason` code is saved separately. Self-hosted Cozy needs a version of the `users` service that supports these fields. Explanations appear on new entries.

If a model request starts, the decision entry includes `modelDurationMs`, measured from the beginning of the Codex turn to the response or timeout and excluding screener reads and exchange reconciliation. When Codex reports usage for that turn, `modelTotalTokens` estimates the total input and output tokens including cached input. The fields measure model response time and token usage. Order submission time and cost are outside those measurements. Unavailable measurements are omitted. Exchange events and protective exits that do not call the model omit both fields.

After reconciling fills, the built-in Bybit broker stores the entry type (`continuation` or `reversal`) in its position ownership record. The type survives restarts and partial closes. On the next decision, the model receives `ownedByStrategy: true` only for verified positions, along with `entrySetup` when known. The entry type stays in the runtime and is never inferred from price movements. Authorization to close is checked separately.

## Verification

Run `npm test` from the repository root to test with a local HTTP server and mock broker and strategy implementations. The tests cover two isolated agents, the decision, order, and fill sequence, pause, approval expiry, per-symbol data freshness, risk limits, preview, cancellation, and state persistence across restarts.
