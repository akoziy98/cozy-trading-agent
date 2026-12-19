# Bybit positions and the trading runtime

[Русский](trading.ru.md)

## Available interfaces

| Interface | What it does |
| --- | --- |
| Local Cozy MCP, `cozy_bybit_account` | Reads open positions and orders for linear USDT contracts on the connected account. `includeWallet: true` adds a Unified USDT wallet summary. This optional tool requires a separate read-only Bybit key. Before querying Bybit, it checks access to the Cozy agent and verifies that the environments match. |
| Cozy HTTP, `/api/agent/v1/agents/{id}` | Returns the active revision, market data, and operator commands, and accepts acknowledgements and journal entries. `/context` and `/session-context` only provide Cozy data. The agent API and MCP leave order placement, cancellation, and amendment to the trading runtime. The legacy server route `/api/users/v1/bybit/trade` is outside this integration. An `open` entry in the observation journal records a decision without executing a trade. |
| Cozy profile and trading widget | Configure the Bybit key in the profile. The trading widget shows positions and lets the owner trade manually through the same browser connection. Cozy stores an encrypted connection for the approved runtime. Exchange keys are kept outside both the profile and session MCP. |
| Local [runtime from this repository](../agent-runtime/README.md) | The built-in [Bybit broker](../broker/bybit/README.md) gets the saved Bybit connection only after the launch is confirmed. In trading mode the runtime uses its built-in Codex decision module and independent position risk controls. `model-api-observe.mjs` returns observation decisions, and `bybit-observe.mjs` reads the account over REST. Live trading requires the trading broker and a strategy. |

<a name="подключить-чтение-счёта"></a>

### Connect read-only account access

**Planned browser setup without environment variables.** In this proposed flow, the user enters their keys once in the **Trading** widget and separately grants their local agent read access. The browser stores a non-exportable signing key in its profile and signs Bybit requests itself. The local MCP receives only a fresh snapshot of positions and open orders. The Cozy setup token and the model receive no API key, secret, or general signing access. The read grant is separate from the setup token.

Pairing binds a specific browser profile, Cozy origin, agent, and Bybit connection. Stop providing data when the user revokes access, signs out, or disconnects the account. Requests are unavailable while the authorized browser profile is closed. Treat stale or incomplete snapshots as inconclusive. To work with the browser closed, use a separate local connector that stores the key on the device and keeps it off the Cozy server.

To get an account snapshot in the **local MCP** today, use a separate read-only key. Add both settings to the private environment file for `run-mcp.mjs` after following the [observation setup](observation.md). Regular observation without account access does not require either setting.

```dotenv
COZY_MCP_BYBIT_API_KEY=READ_ONLY_API_KEY
COZY_MCP_BYBIT_API_SECRET=API_KEY_SECRET
```

The standard local MCP supports Bybit Mainnet only. Remove `COZY_MCP_BYBIT_ENVIRONMENT` from older configurations. Any value other than `mainnet` prevents startup.

Reconnect the MCP and call `cozy_bybit_account({})`. It signs `GET /v5/position/list` and `GET /v5/order/realtime` locally with `category=linear&settleCoin=USDT`. The snapshot includes sizes, prices, and `unrealizedPnlUsdt` when available. It covers the entire connected account in that segment. Confirm agent ownership separately. If the tool is unavailable or the read fails, report that account state is unknown. [Bybit positions](https://bybit-exchange.github.io/docs/v5/position) · [Bybit open orders](https://bybit-exchange.github.io/docs/v5/order/open-order)

## Verify the trading runtime connection

The owner selects **Approve trading** in the algorithm's **Trading approval** section. Authorization covers all revisions of that algorithm. In `trade` mode, the built-in broker manages all linear USDT perpetual positions on the connected Bybit Mainnet account, including positions opened manually. Use one trading runtime per account. To run another runtime in parallel, connect a separate Bybit subaccount in a separate Cozy profile.

The owner also turns on **Allow entries** in the algorithm list. To verify the connection, use the standard `run.mjs --check-connection` command with the same private `profile.env` file. For public Cozy, the file contains `COZY_API_ORIGIN=https://cozy.marketmaking.tech` and the account token. If only one algorithm is enabled, the runtime selects its UUID automatically. The broker retrieves credentials from the saved Cozy connection. [Connection check command](../broker/bybit/README.md#one-cozy-token)

<a name="добор-позиции"></a>

## Scale into positions

Scale-ins are off by default. In the AI agent widget, turn on **Scale into positions** under the strategy limits. If trading is already approved, the widget asks you to **Confirm scale-ins** before saving new or changed settings. Check the active revision after saving. Autosave can apply a ready strategy immediately.

For API or profile MCP setup, add this example as `limits.scaleIn` in the full draft. Omit the object to disable scale-ins.

```json
{"maxAdds":3,"notionalUsdt":6,"cooldownSeconds":1800}
```

- `maxAdds` allows 1 to 3 adds per position, excluding the initial entry. A confirmed partial fill counts once for the whole order. A partial exit leaves the count unchanged. A new count starts after a confirmed full exit.
- `notionalUsdt` caps each add at a positive amount up to `maxTotalNotionalUsdt`. Here each add is at most 6 USDT. The broker skips the order if rounding to Bybit's minimum would exceed the cap. The add must fit the remaining total limit after open positions and pending entries. An add uses the existing position slot, even at `maxPositions`.
- `cooldownSeconds` sets the wait after the last fill of the initial entry or an add. Use 1 to 2,592,000 whole seconds. Here the wait is 30 minutes. A continuous signal can qualify if fresh readings still meet all entry criteria in the same direction.

Use a Cozy service and local runtime that support `limits.scaleIn` and the `increase` decision. Update older checkouts and prepare a plan for the active revision. Built-in Codex trading supports adds, including the F7 scan. Custom trading adapters must implement `increase` explicitly. Observation, `--dynamics-rules` and Block 58 do not propose these adds.

Exits take priority. The agent can add only to a position it opened under the active revision, on the same account, symbol, side and `positionIdx`. It must verify the original opening time and fills. A working order in the slot, manual control, an entry pause or a failed risk check blocks the add. The loss limit applies to the whole position. Holding time still starts at the original entry. In the journal, `decision/increase` records the proposal. Look for a separate exchange fill. [Verify fills after a restart](../broker/bybit/README.md#scale-in-state)

<a name="как-запустить-торговый-рантайм"></a>

## Launch the trading runtime

For a live launch, the owner explicitly sets a maximum loss per position and a maximum holding time in Cozy or disables either check, then applies the revision. Follow the [strategy preparation steps](setup.md#prepare-the-strategy-for-live-trading) before every launch in built-in mode.

**Standard built-in mode.** Prepare a JSON specification with `metrics` and `historySamples`. `metrics` lists the screener metric IDs needed to evaluate initial candidates. `historySamples` is an integer from `0` to `6` and sets how many prior samples the compact context includes. Choose metrics that cover both entry and position management. This example includes price, price change, and three prior samples.

```json
{"metrics":["current_price","price_delta_per"],"historySamples":3}
```

Set `COZY_AGENT_ID` to the UUID of the algorithm you read and use the existing private `profile.env` file.

```sh
checkout=/absolute/path/to/cozy-trading-agent
agent_id=AGENT_UUID
profile="$HOME/.config/cozy/profile.env"
spec=/absolute/path/to/strategy-spec.json
plan=/absolute/path/to/strategy-plan.json

COZY_AGENT_ID="$agent_id" node --env-file="$profile" "$checkout/agent-runtime/prepare-strategy.mjs" \
  --spec "$spec" --output "$plan"
```

`prepare-strategy.mjs` reads the active Cozy revision with a GET request and saves the plan locally. From that plan, the runtime builds a request with the selected metrics, history, Pine values, and managed positions. The request limit is 32 KiB. Coverage depends on the screener results for the current cycle. If the active revision changes, review it and generate a new plan.

Standard built-in mode disables entries labeled `reversal` by default. To enable them, set the numeric parameter `AllowReversal = 1` in the Cozy strategy and specify the condition under **Entry criteria** (`entryCriteria`). Apply the revision and add `reversalEntryCriteria` to the local specification with the exact text of the condition. Plan preparation checks that text against the active revision.

Evaluate F7 and signed price deviation using the active strategy criteria. The model returns `setup: null` if the strategy defines no explicit setup for the trade.

For a strategy that exits based on the entry deviation, add `countertrendExit` to the specification. Include `current_price` and `price_delta_per` in `metrics`. `minEntryParameter` and `recoveryParameter` refer to numeric parameters in the active strategy. `stopAfterSeconds` and `profitableAfterSeconds` set position age thresholds for the scenario stop and the time-based profitable exit. The runtime preserves the original deviation and first entry price for the stop, including for `setup: null`. It measures recovery from the current average entry price. An add requires both the current and proposed prices to stay inside the original stop and the position age to be below `profitableAfterSeconds`. USDT and holding-time risk limits apply independently.

**Optional two-timeframe F7 scan.** When the strategy uses this rule, add `countertrendEntry` to the specification. Replace both IDs with the two indicators selected in the active revision and check the exit settings against the strategy.

```json
{
  "metrics": ["current_price", "price_delta_per", "quote_volume", "market_din"],
  "historySamples": 0,
  "countertrendEntry": {"kind":"f7", "fastIndicatorId":"ID_5M", "slowIndicatorId":"ID_1H"},
  "countertrendExit": {
    "minEntryParameter":"MinEntryDeviationPct", "recoveryParameter":"RecoveryTargetPct",
    "stopAfterSeconds":3600, "profitableAfterSeconds":86400
  }
}
```

The runtime reads every page of each saved screener and checks the filters and fresh price deviation before limiting the model input. Both `F7` plots must read `+1` for a long at or below the negative threshold, or `-1` for a short at or above the positive threshold. The threshold comes from `countertrendExit.minEntryParameter`. Account exits take priority. With scale-ins enabled, the runtime tracks open positions separately and ranks up to 12 qualifying signals for opens and adds by absolute deviation, then ticker. It reserves a place for a new opening when one qualifies. With scale-ins off, owned rows get priority in the 12-row input. A failed page or interrupted scan defers entries. Missing or stale Pine values exclude that candidate. The runtime checks both signals in strict mode before asking the model.

If the model proposes an opening or an add, the broker first checks the account, open orders and order book. Then the runtime reads both F7 signals again for the selected symbol and screener. At submission it checks the age of the original price and screener metrics, the indicator settings and the candle versions used by the final read. A new tick on either timeframe or a dependent series after that read blocks the order, even within the same bar. The next cycle can reconsider the symbol. Account exits do not require this check.

For a live launch, pass the required absolute path to the prepared plan. This command can send real orders.

```sh
COZY_AGENT_ID="$agent_id" node --env-file="$profile" "$checkout/agent-runtime/run.mjs" \
  --strategy-plan "$plan"
```

**Dynamics 2 experiment («Динамика 2»).** Run `run.mjs` with `--dynamics-rules` and specify the entry window with `--entry-minutes`. The runtime prepares and validates the active revision’s rules before trading. The built-in candle rules evaluate reversals when the numeric `AllowReversal = 1` and `MinReversalBouncePct` is positive. Standard built-in mode uses the local file supplied through `--strategy-plan`. [Launch Dynamics 2](../agent-runtime/README.md#connect-an-external-runtime)

**Block 58.** Add `"strategyState": { "kind": "block58", "version": 1 }` to the input specification for `prepare-strategy.mjs`. Generate the plan for the active revision and use it with `--strategy-plan`. [Block 58 configuration and state files](../agent-runtime/README.md#block-58-strategy-recovery)

Risk controls operate independently of the model and use reconciled Bybit positions. Pausing entries leaves exits enabled while authorization remains valid. To connect an external trading adapter, set `COZY_RUNTIME_ADAPTER` and follow the [runtime adapter contract](../agent-runtime/README.md#adapter-contract). Observation adapters are limited to observation.

## Trading adapter contract

The process keeps the Bybit API key and secret in its secret store, available only to the exchange connector. It signs requests locally. Keep secrets out of the chat, model, Cozy configuration, tool responses, and journal. Cozy tokens grant access to the relevant Cozy interfaces only. Test the adapter against fixtures first, then use Testnet if that is part of the test plan. Verify Mainnet separately under the owner’s supervision. [Bybit REST signing](https://bybit-exchange.github.io/docs/v5/guide)

1. **Reconcile the account.** The built-in broker reads positions and working orders through signed REST calls. It marks the account `exclusive`, assigns `ownerAgentId` to all open positions, and uses the order ID to determine the ownership of working orders. Reconcile uncertain orders by ID and return `ready: false` until you confirm the snapshot or the order outcome. Before closing, verify the actual position slot, side, and size. [REST positions](https://bybit-exchange.github.io/docs/v5/position) · [REST working orders](https://bybit-exchange.github.io/docs/v5/order/open-order)
2. **Form a decision.** On each cycle, `decide` receives the active Cozy revision, fresh data from named screeners, and the account snapshot. Return one of `wait`, `hold`, `open`, `increase`, `reduce`, `close`, or `cancel`. Use `open` only for an empty slot. For `increase`, use the verified position’s side and slot and omit `limitOrder.quantity`. For `cancel`, include the working order's `orderId`. See [resting limit orders](../agent-runtime/README.md#resting-limit-orders) for exact prices, quantities, and cancellation. For a trading intent include `symbol` and `positionIdx`, for an entry also include `side`, and include `screener` when there are multiple screener results. List the Cozy metrics used to decide in `requiredMetrics`. Keep evaluating exits for managed positions even when a symbol drops out of a screener. Manage it using exchange data and use `marketForSymbol(symbol, screener)` to request any Cozy exit metrics for the symbol in the same revision.
3. **Check before sending.** `broker.submit({ intent, config, revision, decisionId, authorize, report })` verifies authorization, a fresh exchange quote, current account state, and ownership of the affected scope. For `open`, the broker can raise a calculated quantity to Bybit’s minimum. For `increase`, it must stay within the per-add cap. Check price and quantity increments and exchange limits for both. The runtime applies `maxTotalNotionalUsdt` and `maxPositions` using the calculated notional, current positions, and pending entries. Before sending, call synchronous `authorize(latestAccount, { entryNotionalUsdt })` for an entry or `authorize(latestAccount)` for an exit. The runtime rechecks the revision, commands, and trading authorization. For an increase, recheck the original metrics for freshness at dispatch. Submit only if authorized. [Bybit instrument specifications](https://bybit-exchange.github.io/docs/v5/market/instrument)
4. **Send the order directly to Bybit.** Use signed REST `POST /v5/order/create`, `/v5/order/amend`, or `/v5/order/cancel`, or a separate authorized WebSocket `/v5/trade` with `order.create`, `order.amend`, and `order.cancel`. Subscribe to events on the private `/v5/private` connection. Save a unique `orderLinkId` (up to 36 characters) before sending and link it to `decisionId` and the returned `orderId`. [REST orders](https://bybit-exchange.github.io/docs/v5/order/create-order) · [Trade WebSocket](https://bybit-exchange.github.io/docs/v5/websocket/trade/guideline)
5. **Manage the position and confirm the outcome.** An `accepted` request is an acknowledgement. Verify the order status through `order.linear`, partial and full fills through `execution.linear`, and the actual remaining position through `position.linear` or REST. Change only orders the agent owns. Use the protection specified by the strategy, such as exchange TP/SL via REST `POST /v5/position/trading-stop`, and verify it after partial fills. For `reduce` or `close`, use the side opposite the current position, the same `positionIdx` (`0` in one-way mode, `1` for long and `2` for short in hedge mode), `reduceOnly: true`, and a size no greater than the reconciled remainder. [Order statuses](https://bybit-exchange.github.io/docs/v5/websocket/private/order) · [Position stream](https://bybit-exchange.github.io/docs/v5/websocket/private/position) · [Bybit position protection](https://bybit-exchange.github.io/docs/v5/position/trading-stop)
6. **Resolve uncertain orders.** After a timeout, report `uncertain`, block competing actions in the affected scope, and find the original order by the same `orderLinkId` using `/v5/order/realtime` and, if needed, `/v5/order/history` and `/v5/execution/list`. A missing order in one response is inconclusive. Confirm the outcome before submitting a replacement. Send separate `accepted`, `partial`, `filled`, `cancelled`, `rejected`, or `uncertain` statuses through `report`, linked to the decision. Keep the full private ledger in the runtime. [Order reconciliation](https://bybit-exchange.github.io/docs/v5/order/open-order) · [Bybit order history](https://bybit-exchange.github.io/docs/v5/order/order-list)

<a name="команды-оператора"></a>

## Operator commands

The supplied `agent-runtime` handles communication with Cozy. Adapters use that communication loop. The runtime obtains its own service token at launch, and the owner only supplies their Cozy profile token. If you are building a compatible runtime from scratch, the following routes under `/api/agent/v1/agents/{id}` use the runtime service token.

| Call | Purpose |
| --- | --- |
| `POST /bybit-credentials` | Returns the saved connection to a confirmed runtime in trading mode. A follow-up request with the connection ID confirms that it is still current and omits the keys. |
| `GET /runtime-config` | Reads the active revision, limits, and execution settings without querying the screener. Requires a runtime launch token. |
| `POST /heartbeat` | Binds a persistent `runId` and acknowledges command versions, the active revision, and authorization. Also returns the owner’s current execution settings. |
| `GET /context` | Returns the active strategy and market results from named screeners. `?symbol=…` returns metrics for an instrument outside the results. Use the exchange connector for account state. |
| `POST /operations/poll` and `GET /operations/{operationId}/context?runId=…` | Manual operations and their pinned context. A preview uses the draft in observation mode. Other operations use the revision active when the operation was requested. |
| `POST /operations/{operationId}/result` and `POST /journal` | Operation reports, brief decisions, and exchange events. Link each decision, order acknowledgement, and fill. Keep the full private account snapshot out of Cozy. |

- The runtime acknowledges the Cozy command version it applied. `tradeAuthorization` is required for all automated opens, increases, reductions, and closes. Opens and increases also require a `lease`. The runtime checks expiry locally before sending. The broker separately confirms that the connection is unchanged using its ID, without requesting keys again. An entry pause leaves exits enabled while authorization is valid and the account has been reconciled. Revoking authorization blocks automated entries and exits. Any orders already resting on Bybit can still fill while they remain active.
- The shared AI agent profile sets `accountSnapshotMaxAgeMs` (maximum age of account reconciliation), `orderbookMaxAgeMs` (maximum age of the order book quote), and `marketSlippageBps` (how far a limit IOC order may be priced from the best quote). The defaults are 30,000 ms, 30,000 ms, and 50 bps (0.5%). The owner changes these settings, and the runtime receives them at startup and on the next heartbeat without a revision change. If an older server omits the fields or sends invalid values, the runtime keeps the last applied policy. Screener signal freshness and strategy-specific risk limits have separate settings.
- The target hold time (`targetHoldSeconds`) sets the strategy’s intended holding period. The runtime checks enabled protective thresholds separately. `limits.maxHoldSeconds` accepts a duration from 1 second to 30 days or `"unlimited"`. `limits.maxLossUsdt` accepts a positive USDT amount or `"disabled"`. Configure any blank value before starting. If a protective threshold triggers and authorization is valid, the runtime initiates an exit. Enabled protections remain in effect after the entry window ends as long as trading authorization and the exchange connection remain active.
- Cancelling entries (`cancelEntries`), handing a position to the user (`takeover`), returning control to the agent (`handback`), resuming entries, and stopping (`stop`) are separate commands. When cancelling entries, process only working entry orders owned by the agent. Confirm operator takeover or handback after reconciliation, and show the operator any remaining orders and protections. Stop ends the automated schedule and reports the positions and orders still on Bybit. Use takeover to record manual control for a specific slot. [Configure resting limit orders](../agent-runtime/README.md#resting-limit-orders)

### Block 58 operator actions

- Turn off **Allow entries** to pause entries. The runtime can still manage exits on verified slots while it has authorization. Working entry orders can fill until Bybit confirms cancellation. Use **Cancel entry orders** to request cancellation separately.
- **Stop agent** ends automated trading and reports the open positions and working orders the runtime can verify. Working orders may remain on Bybit. Start the agent again to reconcile with the same local state before resuming automation. If the process exited before Stop was confirmed, complete the [interrupted Stop recovery](../agent-runtime/README.md#recover-an-interrupted-stop) first.
- **Return to agent** applies to the selected symbol and position slot. Close the position and clear its working orders on Bybit before returning control. In the widget, select **Return to agent** and confirm the operation. For a recorded takeover, Cozy uses `handback`. For a recovery hold, the owner acknowledges its exact finding and version via `resolveRecovery`, or in the same `handback` if the slot has both holds. The runtime lifts the recovery hold after Cozy confirms the operation and a fresh check verifies the slot is flat with no working orders or unresolved requests. If the finding changes while you confirm, select the current finding.
