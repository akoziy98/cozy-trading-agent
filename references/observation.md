# Observe the market with a Cozy strategy

[Русский](observation.ru.md)

Observation reads market data and records decisions in Cozy. It cannot place orders. Journal entries for `open`, `reduce`, and `close` capture the model’s decisions without changing the account.

## Connect the local MCP to a chat

1. Save the algorithm in **Observe** mode and copy its UUID from **Overview → State**. Use a private `profile.env` with the token from **Profile → AI agent** and `COZY_API_ORIGIN=https://cozy.marketmaking.tech`. [Set up Cozy](setup.md)
2. Install the dependencies from the [repository root](../README.md#installation). In Codex, register the local stdio MCP in `observation` mode with the same token file. This mode requires the algorithm UUID and uses the existing token. In the examples below, `checkout` is the absolute path to the repository root.

```sh
checkout=/absolute/path/to/cozy-trading-agent
codex mcp add cozy-observation --env COZY_MCP_MODE=observation --env COZY_AGENT_ID=AGENT_UUID -- \
  /absolute/path/to/node --env-file="$HOME/.config/cozy/profile.env" \
  "${checkout}/agent-runtime/run-mcp.mjs"
```

In Claude Code or Kimi Code, register the same command and environment variables as a local stdio MCP. Web chat requires a remote MCP. [MCP in Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

## Run one cycle

Ask a connected client to “Run one observation cycle for the active strategy, record the decision in Cozy, and name the screeners and metrics you used.”

1. Call `cozy_agent_context`. It returns the active revision’s configuration, or the saved draft if there is no active revision. `markets` contains the named screener results. `market` repeats the first set for compatibility, so analyze it only once. If needed, use `screener` to select by name, `offset` to page through results, or `symbol` to get data for an instrument outside the results. Use `offset` and `symbol` separately. Read only what the decision requires and retain any indication that coverage is incomplete.
2. Apply the criteria and numeric parameters as described. Check each required metric’s status and source timestamp for that symbol. Distinguish a fresh zero from a missing or stale value. Keep requesting fresh data for watchlist symbols even after they leave the screener results. Use account data to establish whether a position exists.
3. Write one short decision. If the context includes `observationTicket.id`, call `cozy_record_observation` with that value in `observationId`. Send `action`, `symbol` if needed, an `explanation` of up to 500 characters, and any `watch.add` / `watch.remove` changes. Name the source and give a specific reason. If there is no ticket, skip the write and tell the user the journal was not updated.
4. Check for the `recordedAt` acknowledgement. In Cozy, find the decision in the **Journal**, and the watchlist symbols and timestamps in **Overview → State**. Use the continuous observer for repeated runs. A manual chat does not stay active on its own.

`nextRequestAt` tells you when to repeat a request of the same type. `sessionObservation.nextAt` separately gives the earliest time for the next journal entry if a write limit still applies. On `401` or `403`, check the token and its access scope. On `409`, reread the revision and state, check the schedule, and look for another observer. Verify a fresh snapshot before retrying a write.

<a name="непрерывное-наблюдение-на-mac"></a>

## Continuous observation on Mac

Local Pine adds fresh values for the strategy’s selected indicators to the observer’s context. You can close the browser while the observer runs on the Mac. [Set up local Pine](../pine-local/README.md)

Run the observer from this repository with Node.js 24 or later. It uses your local Codex CLI sign-in. Supply the algorithm UUID and the same private `profile.env` with the Cozy origin and profile token.

```sh
checkout=/absolute/path/to/cozy-trading-agent
COZY_AGENT_ID=AGENT_UUID node --env-file="$HOME/.config/cozy/profile.env" \
  "${checkout}/agent-runtime/run-session-observer.mjs"
```

Use `model-api-observe.mjs` only for observation through a compatible model API. Configure that adapter with the model API address, model name, and provider key separately from the Cozy token. [Configure the adapter](../agent-runtime/README.md#adapter-contract)

In **Overview → Local Codex**, start observation if it has not started yet. For a test run, add `--cycles 3` after the script name to get three confirmed journal entries. Omit the flag for normal use. The loop can keep running while the Mac stays awake and the process is active. **Pause observation** and **Stop observation** stop market reads and model calls. The process keeps checking for commands so you can restart it from the same widget. A slow analysis leaves the **Check interval** setting in effect. Market reads, command checks, and journal writes follow separate schedules.

Keep one local loop per agent. One-off writes through MCP conflict with an active continuous observer. For a clean run and token measurement, follow the [experiment protocol](token-efficiency.md).

### Integrate directly over HTTP

The client sends the profile token in `Authorization: Bearer` on requests under `/api/agent/v1/agents/{id}`. Journal writes and the continuous loop are available only in observation mode. Replacing the token revokes the old one.

| Route | Purpose |
| --- | --- |
| `GET /session-context` | Configuration, `revision`, `markets` / `market`, `watchlist`, and time of the next check. HTTP also supports `limit` separately from `symbol` queries. |
| `POST /session-heartbeat` | Bind a `runId` UUID for the continuous loop. Schedule the next heartbeat from the response and respect `enabled` and `sessionLoop.version`. After stopping, only check for commands. |
| `POST /session-observation` | `observe` allows you to save a decision UUID, current `revision`, action, and optional symbol, explanation, snapshot time, and watchlist changes. For a continuous process, pass `loop: {runId, version}`. Repeating a request with the same ID and unchanged content is idempotent. |

The MCP client uses its own `observationTicket` for this operation. When integrating directly, follow the runtime’s HTTP contract. An MCP ticket applies only to the MCP operation.
