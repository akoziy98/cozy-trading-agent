# Export the Cozy journal and Bybit trade history

[Русский](bybit-export.ru.md)

Run from the root of `cozy-trading-agent` with Node.js 24 or later and your existing Cozy profile file. The Cozy server signs the Bybit V5 requests to `GET /v5/execution/list` and `GET /v5/position/closed-pnl`. Keep exchange keys out of the profile file and script arguments. The export can run without activating the algorithm or obtaining a trading runtime token.

```sh
node --env-file="$HOME/.config/cozy/profile.env" \
  skills/analyze_trades/scripts/export-trade-history.mjs \
  --agent-id "$COZY_REVIEW_AGENT_ID" \
  --revision "$COZY_REVIEW_REVISION" \
  --start "$COZY_REVIEW_START" \
  --end "$COZY_REVIEW_END" \
  --through "$COZY_REVIEW_THROUGH" \
  --out "$COZY_REVIEW_OUT"
```

Pass the algorithm UUID and the revision used in the run. Use ISO 8601 with an explicit time zone for all three dates. Set `--start` and `--end` to the actual start and end of the trading window. Use `--through` as a later cutoff for checking related fills and closes. It defaults to `--end`. Set `--out` to a separate private directory outside the repository and skill directory. For public Cozy, set `COZY_API_ORIGIN=https://cozy.marketmaking.tech` in the environment. The default for a local installation is `http://localhost:8080`.

The script first reads the algorithm's journal with the profile token. It then fetches trade history for symbols with exchange order IDs in the window. Repeat `--symbol` to include additional symbols that independent evidence ties to the run, for example when their original records have aged out of the journal. Pagination covers only journal records that Cozy still retains.

In `trade-review.json`, check the window boundaries and journal coverage, then review each symbol's `executions` and `closedPnl` fields. Match orders and fills to Cozy decisions by their IDs. Rows for the same symbol with other IDs may be manual trades or orders from another algorithm. Before linking a late external close to an episode, check the side, size, position state, and all fills between entry and exit. Leave ambiguous matches unconfirmed. Assign trading fees and funding to the relevant episode and account for late closes outside the trading window's realized PnL.

If the profile, connection, or read route is unavailable, inspect the actual error and use a previously saved signed export if it covers the interval. Otherwise, report the confirmed Cozy records and specify which exchange figures could not be reconciled.
