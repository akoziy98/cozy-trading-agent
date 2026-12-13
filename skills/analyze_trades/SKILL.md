---
name: analyze-trades
description: Analyze a completed Cozy Trading strategy run, reconcile Bybit fills with agent entry, hold and exit decisions, diagnose failures, and propose testable edits to Strategy settings. Use for post-trade review, not for launching or changing live trading.
---

# Review Cozy trades

[Русский](SKILL.ru.md)

Review completed Cozy algorithm runs and reconcile journal entries against Bybit fills. [Cozy platform](https://cozy.marketmaking.tech/)

Reconstruct actual trades and decisions, identify whether problems came from execution or strategy, and propose changes that can be tested on a replay. Use read-only access for the review. Launching an agent or changing settings, access, or orders requires a separate task.

1. Identify the algorithm, revision, review interval with its time zone, and actual start and end of the run. Retrieve the strategy text, criteria, parameters, screeners, and limits used for that revision. If the user leaves the window unspecified, use the named algorithm's last completed run and state that choice.
2. Run the [API export for the Cozy journal and Bybit history](references/bybit-export.md) for the run window and through the cutoff for checking late closes. Match records by `orderId` and `orderLinkId`. Report fully filled and partially filled orders, closed position episodes, remaining position size, and PnL separately. Include every traded symbol and report unfilled attempts separately. Identify any gaps if the API is unavailable or the export is incomplete. Use exchange records to verify fills.
3. Read the [review methodology and reconciliation rules](references/methodology.md). Review entry, holds, and exit for each episode. Verify the information available to the model at decision time. Identify observable alternatives and mark those the available data cannot confirm.
4. Attribute a problem to the strategy, model, data, runtime, connector, or exchange only when the evidence supports it. Identify expected guardrail blocks and cancellations separately. Reconcile per-symbol totals to the run total.
5. Provide ready-to-use wording for **Description**, **Entry criteria**, and **Exit criteria**. For each parameter, specify its name, unit, value, and rationale. Identify which proposals are strategy settings and which require code changes, such as hard stops, timers, or new metrics. Mark changes tested on data and hypotheses for replay. Apply edits only on a separate request.

Save the report separately from the verification data. Include a summary of all trades, an entry, hold, and exit timeline for each episode, a complete decision journal, and a draft strategy. Keep real-run data outside the skill directory. Limit exports to review data and exclude keys, complete Codex archives, and unrelated positions.
