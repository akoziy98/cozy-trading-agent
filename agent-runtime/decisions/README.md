# Trading decisions and shadow runs

[Русский](README.ru.md)

This module reads the published strategy and uses a fresh Codex thread. The model receives compact readings from named screeners, recent history, and details of the agent's confirmed positions when available. It returns a structured intent. The code revalidates the symbol, screener, metrics, direction, and conditions.

For the public platform, set `COZY_API_ORIGIN=https://cozy.marketmaking.tech` in your private environment file. [Connect to Cozy](../../references/setup.md)

## Entry setups in standard built-in trading

The `reversal` label requires two conditions. The active revision must define the numeric parameter `AllowReversal = 1`, and the local plan's `reversalEntryCriteria` must quote the reversal condition from that revision's `entryCriteria` verbatim. The active strategy governs how the F7 signal and signed price deviation are evaluated. If the strategy defines an entry without a specific setup, it receives `setup: null`. The `countertrendExit` calculation uses the saved deviation at entry. [Prepare a strategy plan](../../references/trading.md#launch-the-trading-runtime)

With [scale-ins](../../references/trading.md#scale-into-positions) enabled, Codex checks exits first. An eligible position carries `scaleIn` with its opening revision, add count, first entry price and last entry fill time. The model also sees the reserved and remaining notional in `exposure` when available. `entriesAllowed` can stay true when `openingsAllowed` is false because an `increase` uses an existing slot. Each add needs a fresh same-direction signal from the screener, including both F7 readings when configured.

## Measure a run without placing orders

After `npm ci`, run the command from the repository root with Codex already signed in.

```sh
COZY_AGENT_ID=AGENT_UUID node --env-file="$HOME/.config/cozy/profile.env" \
  agent-runtime/run-trade-shadow.mjs --minutes 60
```

The built-in shadow run reads a published algorithm in trading mode through the profile token. It checks proposed entries against fresh market data. Check exit scenarios separately using test position snapshots. The shadow run has no private account access and cannot place orders. It leaves the algorithm's mode and Cozy journal untouched and sends no trading runtime heartbeat. The clock starts when the model first returns a result. A separate readiness timeout ends the run if fresh context or the model is unavailable. A revision change interrupts the run in progress.

The JSON summary breaks out market polls, model calls, skips, errors, latencies, intents that passed revalidation, total token usage, cached and uncached input tokens, output tokens, and incomplete counters. Usage includes the first request and any startup attempts before the one-hour window. The summary contains no prompts, model replies, or keys. This run measures the decision process. Strategy performance and trade outcomes require separate evaluation.

<a name="эксперимент-с-правилами-динамики-2"></a>

## Dynamics 2 rules experiment

After `npm ci`, run from the repository root with a Cozy profile token and a signed-in Codex session.

```sh
node --env-file="$HOME/.config/cozy/profile.env" \
  agent-runtime/run-dynamics-experiment.mjs --agent-id "$COZY_AGENT_ID" --cycles 5
```

At startup, Codex receives the published strategy text and parameters and returns a JSON program. The compiler validates the schema and checks the thresholds against the revision. The runtime executes the rules locally. When the revision changes, restart the experiment with a new program. The experiment supports one Cozy screener. Custom indicators require a separate evaluation rule.

During each cycle, the local runtime reads every page from the same snapshot generation, collects three distinct readings of price and market activity, and runs the program on the whole screener result set. The first two cycles build the history. With zero or one confirmed candidate, the runtime skips the model call that selects a candidate. With several candidates, the model receives a shortlist of up to five rows and returns an identifier or `null`. The runtime validates the identifier and data freshness and explains the decision using the readings. The `program`, `decision`, and `summary` events are written as JSON Lines. `summary` reports scan coverage, model calls per stage, message sizes, timing, and available token counts.

`AllowReversal = 0` enables the local continuation rules (v1). `AllowReversal = 1` enables the candle-based continuation and reversal checks (v2). In v2, the runtime requests 60 closed one-minute candles from `/api/candles/history` for each of the eight most active signals, with up to four concurrent requests. The history ends at the start of the minute in which the signal occurred. The check only uses candles that had been published by the time of the signal. If the series is incomplete or the signal goes stale during the read, the runtime skips the entry for that symbol.

Both setups require three closely spaced readings that confirm the direction of price and market activity. Before the signal, the 15- and 60-minute moves must point in the same direction and reach volatility thresholds of one and two average true ranges (ATR), respectively. A continuation requires local momentum in that direction and either room before the 15-minute level or confirmation of a nearby breakout. For a reversal, momentum runs against the prior trend, the last two readings confirm a break of the five-minute level, and the bounce from the opposite extreme reaches `MinReversalBouncePct`. The runtime skips extended, ambiguous signals and signals that run into a nearby level. The entry journal shows the setup and the readings that confirmed it. To help the model compare candidates, the runtime also supplies the ratio of average per-minute turnover over the last five candles to the average over the preceding ten when available.

This run only reads the published algorithm and market data in Cozy. It labels signals as simulated and leaves the exchange account unchecked. To test exits, pass a saved model snapshot containing positions. Each position requires `symbol`, `positionIdx`, `direction`, `entryPrice`, `size`, `unrealizedPnlUsdt`, and a confirmed account snapshot time `asOfMs`. The five-minute exit also requires `openedAtMs`. Version 1 uses unrealized PnL as a percentage of notional and the configured fee estimate. Hard stops, risk limits, and order submission remain part of the standard trading runtime.

```sh
node agent-runtime/run-dynamics-experiment.mjs \
  --snapshot /absolute/path/to/model-snapshot.json --as-of 2026-12-06T03:41:35.528+03:00 --preset
```

`--preset` runs the experiment locally with the reference program and leaves the choice open when there are multiple candidates. Replaying a saved incomplete snapshot shows the observed candidates separately from the final decision. `--as-of` specifies the time of the original check. If omitted, the replay uses the latest confirmed timestamp in the snapshot.

## Live execution

A candle-based rejection in Dynamics 2 includes the symbol, side, validation stage, and available readings. A journal entry is limited to 500 characters. When several signals are rejected, the journal includes as many complete reasons as fit and a count of the remainder. The replay result retains the full list of checked candidates.

A standard Dynamics 2 exit begins by evaluating position PnL. Before submission, the broker reconciles the position slot, calculates an executable price from the fresh order book including fees, and sets a reduce-only IOC limit that meets the net threshold. On rejection, the reason and observed prices appear in the journal. [Bybit execution](../../broker/bybit/README.md#execution-and-reconciliation)

The runtime resolves the proposed direction to a position index verified on Bybit, then reads the selected symbol again. It checks the original signal, screener filters, Cozy limits, and operator commands. For a live run with a profile token, the owner sets both protective limits and applies the revision. The loss limit can be a USDT amount or `"disabled"`. The holding-time limit can be a number of seconds up to 30 days or `"unlimited"`. With both checks disabled, exits remain available under strategy rules or on the owner's command.

The loss limit applies separately to each confirmed position using Bybit's unrealized PnL. Holding time starts at the confirmed opening. Reaching either threshold prompts the runtime to request a full reduce-only exit even if the model or screener is unresponsive. Actual loss and fill timing depend on exchange execution. Automated orders stop if the user takes over the position, stops the algorithm, or revokes approval. The protection depends on the local runtime's connection to Cozy and Bybit. It does not place a separate stop on the exchange. [Connect the runtime](../README.md#connect-an-external-runtime)
