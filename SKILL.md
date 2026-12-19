---
name: cozy-trading-agent
description: Use when setting up a Cozy Trading workspace, screener, or AI agent, running or evaluating Cozy market observation, or designing or operating a Cozy agent connected to a Bybit account.
---

# Cozy Trading for AI agents

[Русский](SKILL.ru.md)

Cozy stores the strategy, screeners, limits, journal, and owner commands. A local MCP server connects the chat client to Cozy. The runtime observes the market or trades, and the local Bybit broker reads exchange account state. Choose the mode for the task, check which tools are available, and read the appropriate guide. [Open Cozy](https://cozy.marketmaking.tech)

| Task | Guide | Access |
| --- | --- | --- |
| Configure widgets, screeners, and the strategy, or prepare a launch | [Cozy setup](references/setup.md) | Use the account token from the Cozy profile. Changing settings requires the profile token. |
| Analyze the market, maintain a watchlist, and record observations | [Observation](references/observation.md) | The profile token grants access to the selected algorithm. Recording observations grants no trading authority. |
| Read open positions or design entry, position management, and exit rules | [Bybit and trading mode](references/trading.md) | The user provides only a Cozy token. Once authorized, the runtime passes the saved exchange connection directly to the [local Bybit broker](broker/bybit/README.md). Keep the exchange keys out of the model and MCP. |
| Start a clean run and reduce context | [Token usage](references/token-efficiency.md) | A new thread per launch is already supported. Short context for each analysis is a separate experiment. |

- For the public Cozy service, use `COZY_API_ORIGIN=https://cozy.marketmaking.tech`. For a private installation, use the address provided by the owner. Clarify any missing details about the agent, task, or access. Direct the user to a local environment file or a configured MCP server and keep keys, tokens, and cookies out of prompts. [Connect Cozy](references/setup.md)
- Distinguish the draft from the active revision during setup. Report what you configured, what the owner needs to confirm, and how to verify the result. Preserve the mode and active strategy during unrelated work.
- Complete [strategy preparation](references/setup.md#prepare-the-strategy-for-live-trading) before every live launch in a built-in mode. Read the current draft and active revision, check the thresholds, and flag ambiguous criteria for the owner. For ordinary trading, prepare a local plan and pass its absolute path through `--strategy-plan`. The `--dynamics-rules` mode prepares its rules at launch. [Launch commands](references/trading.md#launch-the-trading-runtime)
- Analyze named screener selections and use fresh metrics for each symbol. Use the `nextRequestAt` value from the specific request type that returned it. Keep tracking watchlist symbols and managed positions even if they leave the screener.
- Trading requires owner approval for the algorithm. Approval covers all revisions of that algorithm and stays scoped to it. The model proposes an intent. Immediately before submission, the broker verifies approval, account, ownership, order state, limits, and Cozy commands. An `open` observation only records a decision. Route execution through the local broker and leave the trading widget and server `/trade` endpoint out of the workflow.
- Keep [scale-ins](references/trading.md#scale-into-positions) off unless the owner requests them. Preserve existing `limits.scaleIn` during unrelated edits. Check exits first. Use `increase` only for a verified position opened by this agent under the active revision. Reserve `open` for an empty slot.
- Keep context small. Read the guides you need, persist state outside the model, and leave chat history out of each cycle. Pass the active strategy, the metrics needed to decide, a short symbol history, and any indication that coverage is incomplete. Keep every input that can change the decision.
