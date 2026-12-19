# Bybit broker for Cozy

[Русский](README.ru.md)

The local broker executes decisions from the runtime. Strategy selection happens in Cozy. The broker runs on Node.js 24 and requires no additional packages. The [Cozy broker factory](adapter.mjs) receives credentials from the runtime in memory. The broker signs requests directly to Bybit and keeps credentials out of the model, MCP, the journal, and local environment files.

<a name="один-токен-cozy"></a>

## One Cozy token

The runtime uses the Bybit Mainnet connection saved under **Profile → Bybit**. In the local `profile.env` file, set `COZY_API_ORIGIN=https://cozy.marketmaking.tech` and add the token from **Profile → AI agent**. To create a connection, save the keys through your Cozy profile. If an existing signing key is stored only in the browser as a non-exportable key, use the same form to save the connection in Cozy. [Open Cozy](https://cozy.marketmaking.tech) · [Environment file](../../.env.example)

Once the owner grants trading access and issues a launch command, the runtime receives a scoped run token. Cozy verifies the owner, mode, approval, and current run before returning the saved key pair. The check before each order uses only the connection ID. Deleting or changing the Cozy connection blocks this process from placing further orders. The key stays active on Bybit until it is revoked there. Remote connections use HTTPS.

Install dependencies in the [repository root](../../README.md#installation) with Node.js 24 or later. Set `checkout` to the absolute path to the repository to check the saved connection.

```sh
checkout=/absolute/path/to/cozy-trading-agent
node --env-file="$HOME/.config/cozy/profile.env" "${checkout}/agent-runtime/run.mjs" --check-connection
```

If only one algorithm is enabled in Cozy, the runtime selects it automatically. If several are enabled, set `COZY_AGENT_ID` to the UUID of the one you want. The command checks Bybit access and exits without submitting orders. To launch the built-in trading runtime, pass a [prepared strategy plan](../../references/trading.md#launch-the-trading-runtime) and verify the published risk limits and the owner's trading approval. The local broker submits orders. [Runtime adapter contract](../../agent-runtime/README.md#adapter-contract)

<a name="исполнение-и-сверка"></a>

## Execution and reconciliation

- The broker supports USDT linear perpetuals on UTA 2.0 in cross or isolated margin mode. It reads the UID and position mode from Bybit and uses the account's existing leverage, position mode, and margin settings. [API key information](https://bybit-exchange.github.io/docs/v5/user/apikey-info) · [Position information](https://bybit-exchange.github.io/docs/v5/position)
- The built-in agent manages all USDT linear perpetual positions on the account, including manually opened positions. Before closing a position, the broker verifies ownership, side and size for the `{symbol, positionIdx}` slot using a fresh account snapshot. An increase also requires the agent’s original entry and fill history. The total notional limit includes working manual entry orders. The cancel-entries operation applies to orders placed by this agent.
- The trading runtime reserves the Bybit UID on the local machine for the duration of the run. This applies even when different API keys belong to the same account. To run agents concurrently, use a separate Bybit subaccount and Cozy profile. Retain the local state across restarts so the broker can reconcile orders with unknown outcomes.
- Entries and closes use Limit IOC with bounded slippage by default. For an entry sized by notional, the broker rounds the quantity to Bybit's quantity step and checks the exchange minimums. Before submitting, the runtime checks the order notional together with open positions and working entries. A close requests the exact position size with `reduceOnly`. [Instrument parameters](https://bybit-exchange.github.io/docs/v5/market/instrument)
- An explicit `limitOrder` supports `PostOnly` and `GTC` at a specified price. Omit the quantity for `increase`. For other actions, any explicit quantity must meet the instrument’s limits. A working entry reserves the notional of its unfilled quantity. The slot counts only once toward the position limit. For explicit strategy limits, the broker verifies `lpaPerp: true`. With this setting, Bybit rejects limit orders beyond the dynamic price limit and preserves the requested price on accepted orders. The owner manages this setting on Bybit. [Bybit price limit behaviour](https://bybit-exchange.github.io/docs/v5/account/get-user-setting-config) · [Order types](https://bybit-exchange.github.io/docs/v5/order/create-order) · [Enable resting limits in a Cozy agent](../../agent-runtime/README.md#resting-limit-orders)
- The AI agent profile sets separate freshness limits for account reconciliation and the order book. Each defaults to 30 seconds. The broker measures the age of an account check with a local monotonic clock and the age of the order book from Bybit's timestamp. The account freshness limit also applies to the Cozy connection check. The default IOC price tolerance is 0.50% (50 bps) from the best ask for a buy or the best bid for a sell. Before recording an order, the broker can refresh a stale account snapshot or order book once. It checks data age and Cozy authorization again immediately before dispatching the signed request. [Bybit order book](https://bybit-exchange.github.io/docs/v5/market/orderbook)
- For a profit-taking exit in the `Динамика 2` strategy, the broker checks visible depth across up to 50 bid levels for a long or ask levels for a short. The reduce-only IOC limit must meet the net profit target before the target holding time expires, or break even after it expires. The broker uses the more conservative of the strategy's fee estimate and Bybit's current taker fee applied to both sides of the trade. If the threshold or sufficient depth for the full position cannot be verified, the Cozy journal records the reason. Verified quotes and the average fill price are available in the local runtime log. Protective exits on loss or time operate independently of the profit threshold. [Bybit fees](https://bybit-exchange.github.io/docs/v5/account/fee-rate)
- When a protective threshold is reached, the runtime interrupts the current model turn. It starts preparing the close while the initial position check is no more than 5 seconds old. It records the decision in Cozy in parallel. At dispatch, the protective reduce-only IOC follows the usual checks for account and order-book freshness, price tolerance, and Cozy authorization.
- The broker records `orderLinkId` on disk before sending and saves `orderId` when Bybit acknowledges the order. If the response is lost, the next pass looks up the original order and avoids submitting a duplicate. A fill requires separate verification. The Cozy journal can still show **Accepted** or **Uncertain** after a reconciliation pass when the terminal state arrives asynchronously. Preserve the local ledger so outstanding orders can be reconciled. [Active orders](https://bybit-exchange.github.io/docs/v5/order/open-order) · [Order history](https://bybit-exchange.github.io/docs/v5/order/order-list)
- The owner can cancel the agent's entry orders. The strategy can cancel its own working limit order by its exact exchange order ID. On stop, the runtime returns a snapshot of positions and orders to the operator. Taking over a position preserves the existing exchange orders and protection. Handing control back to the agent requires a flat scope with no working orders.

<a name="учёт-доборов"></a>

## Scale-in state

For [scale-ins](../../references/trading.md#scale-into-positions), keep the same private runtime directory across restarts. It defaults to `~/.config/cozy/runtimes/<id>` unless you set `COZY_RUNTIME_STATE_DIR`.

- `bybit-broker-ledger.json` records orders before submission and preserves the original entry evidence. Retain it together with the database.
- `scale-in/state.sqlite` binds trades, orders and executions to the environment, account and agent. It tracks the first entry, current size and average price, add count and last entry fill time for each trade in a `{symbol, positionIdx}` slot.
- `scale-in/status.json` is a generated summary for inspection. Check it for mismatches, working orders and reserved notional. Editing it cannot resolve a discrepancy.

Before an increase, the broker reconciles the position and orders with Bybit executions, including reductions. It counts each order once from its first fill and ignores duplicate executions. An unfilled cancellation releases the reserve once confirmed. Manual changes, missing evidence or conflicting records block increases. Reconcile the original records before retrying. Never delete the ledger or database to reset a count.

## Verification

Run `npm test` from the repository root to test MCP, the runtime, and the broker. To run just the broker tests, use the following command.

```sh
node --test broker/bybit/*.test.mjs broker/bybit/integration-smoke.mjs
```

The integration test uses `agent-runtime/` from this repository by default. It simulates Cozy and Bybit requests and runs without real credentials, real orders, or a separate runtime checkout.
