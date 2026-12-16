# Pine on your computer

[Русский](README.ru.md)

The local Pine pilot supplies indicators from the active strategy to the `run-session-observer.mjs` observer and the `run.mjs` trading runtime. It reads the code, parameters, and timeframe from the **My indicators** widget. Candles come from Cozy's public HTTP and WebSocket endpoints, and Pine runs on the computer that hosts the runtime. The model receives indicator names, values, timestamps, and statuses. When Pine is used in a decision, Cozy records a standard journal note so the computed values stay out of the journal. You can close the browser while the computer running the runtime stays on. [Open Cozy](https://cozy.marketmaking.tech)

## Build for development

The public repository includes the integration source. Building Pine requires separate access to `frontend-app/pine-runtime` with the same PineTS version as the terminal. Use strategies without local Pine for standard observation and trading. [Install the agent](../README.md#installation)

1. Run `npm ci` with Node.js 24 or later in both `cozy-trading-agent` and the separate `frontend-app/pine-runtime` checkout. In `cozy-trading-agent`, run `npm run pine:build`. If the engine is elsewhere, pass its path with `npm run pine:build -- /path/to/frontend-app/pine-runtime`.
2. Open **AI agents → Strategy → Custom indicators** and select the indicators you want from the **My indicators** widget. Autosave applies changes to an active strategy. A new agent receives its first active revision at launch. Refer to indicators by name in your entry and exit criteria, and specify the plot when needed.
3. Start local [observation](../references/observation.md#continuous-observation-on-mac) or the [trading runtime](../agent-runtime/README.md#connect-an-external-runtime) with your existing profile token. Once the engine is built, the runtime automatically loads the indicators selected in the strategy.

The runtime refreshes saved configurations about every 10 seconds. Pine adds values for symbols in the screener selections and for managed positions. A trade entry requires fresh values from every selected plot for that symbol. New entries for a symbol wait while candles are loading or a selected plot is unavailable. The runtime checks protective exits independently.

In Observation, the runtime pages through the market selection and requests Pine in batches. It checks freshness again before applying Pine filters, ranking candidates, and building the model input. The journal reports incomplete data or model input when the scan deadline, candle availability, or context budget limits coverage.

A newer tick in the same open candle can coexist with a sampled observation. A changed closed candle, a reconnect, or a new candle invalidates that sample. Trading uses strict snapshot checks.

`request.security()` reads candles for the same Bybit instrument on the NLPINFO timeframes `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, and `1d`. The local cache loads up to 1,440 closed candles for `1m`, 1,000 for `5m`, and 500 for other timeframes in pages of up to 500. The screener keeps a separate forming candle on `1m`, `5m`, `4h`, and `1d`. The shared candle service handles history and subscriptions. The Pine child process requests candle data through a bounded message interface. If an auxiliary series is corrected or disabled during a calculation, the runtime withholds the stale value even if the candle on the main timeframe stays unchanged.

## Existing file-based observation setup

Strategies without a `customIndicators` field can still use an existing `COZY_PINE_ENDPOINT_FILE` configuration. When indicators are selected in the strategy, the runtime reads them from Cozy. Explicitly clearing every selection disables the manual binding.

1. Build the local engine as described above.
2. Use [`workspace-config.example.json`](workspace-config.example.json) as a template for `.cozy/pine-local.json`. Enter the agent UUID and the exact name of its saved screener selection. For a single unnamed selection, omit `name` from the entry. Get `workspaceId` from `cozy_read_workspace_layouts` and retrieve `indicatorId` and the selected `screenerPlotIds` with `cozy_list_workspace_pine_indicators`. The `plotId` identifies a specific Pine plot in a saved indicator. If all plots are selected (`screenerPlotIds: null`), enter the ID of the plot you want. The local binding's `id` is the agent's stable identifier for the column. Cozy supplies the timeframe, source, name, and input parameters. Paths in the JSON file are resolved relative to its directory.
3. From the repository root, run `node --env-file=/path/to/profile.env pine-local/run.mjs`. Use a private `profile.env` with `COZY_API_ORIGIN=https://cozy.marketmaking.tech` and the `COZY_MCP_TOKEN` from your profile. For a self-hosted installation, set the origin in the same environment file or in the JSON `origin` field. Leave the process running. It creates a private `.cozy/pine-endpoint.json` file with the local address and key. Keep this file on your computer. Use `Ctrl+C` for a normal shutdown. If the file remains after a crash, confirm the previous process has stopped before removing it.
4. Add `COZY_PINE_ENDPOINT_FILE=/absolute/path/to/cozy-trading-agent/.cozy/pine-endpoint.json` to your existing private `profile.env`. [Start the observer as usual](../references/observation.md#continuous-observation-on-mac). Pine uses your existing Cozy token and needs no exchange credentials. For multiple agents, add their bindings to the same JSON file and configure their observers to use the same endpoint file.

The process checks saved configurations about every 10 seconds and downloads source code only when it changes. Changes in **My indicators** take effect after they are saved in Cozy, without restarting the process. A disabled plot returns no value. A deleted configuration or loss of access marks the screener selection as incomplete and withholds previous values from the agent.

The loopback service calculates the submitted symbol and screener pairs. Existing configurations may set a custom per-read limit. Watchlist symbols go first, and named selections are served in rotation. Quick reads can return the rows completed so far while the service continues warming candles.

The file-based development mode is still available through [`config.example.json`](config.example.json). It reads source code and parameters from disk at startup and requires no `COZY_MCP_TOKEN`. If your configuration uses `sourceFile`, replace that entry with a workspace binding to enable synchronization.

## HTTP endpoints for the local process

- `GET /api/agent/v1/agents/profile-config/workspaces/{workspaceId}/pine-indicators` returns `{ workspaceId, indicators }`. This is the same widget metadata exposed by the profile MCP, without the Pine source.
- `GET /api/agent/v1/agents/profile-config/workspaces/{workspaceId}/pine-indicators/{indicatorId}` returns one `{ workspaceId, indicator }` record with its source and an `ETag`. Send the returned `ETag` in `If-None-Match`. A `304` confirms the configuration is unchanged and access was checked again.
- `GET /api/agent/v1/agents/{agentId}/pine-indicators/{workspaceId}/{indicatorId}` uses the same format and accepts the local runtime's token. It only returns an indicator selected in that algorithm's active revision.

Pass the token via `Authorization: Bearer …`. If access is lost, the local process stops returning the affected values.

## Testing and publishing

- `node --test pine-local/*.test.mjs` covers transport, freshness, limits, and shared caching without using an account or journal. Set `COZY_PINE_TEST_ENGINE=1` to use the actual PineTS engine from the neighboring checkout and compare its output with the web engine on a set of candles.
- Run only scripts you have chosen and reviewed. The Node child process receives neither the parent environment nor agent tokens. Node's restrictions limit access. Untrusted code requires full isolation.
- The pilot was tested on macOS. Local configuration, the key, and the built bundle live in `.cozy/` outside Git. Workspace indicator sources come from Cozy. The build pins the PineTS version. [PineTS v0.14.0](https://github.com/LuxAlgo/PineTS/releases/tag/v0.14.0)
