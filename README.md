# Cozy Trading Agent

[Русский](README.ru.md)

A local toolkit for running AI agents on Cozy. MCP connects a chat client to strategies, screeners, and the journal. The runtime can observe the market on a schedule and trade through the local Bybit broker with owner approval. The skill teaches the agent how to use these tools. [Open Cozy](https://cozy.marketmaking.tech) · [Runtime and MCP](agent-runtime/README.md) · [Skill](SKILL.md)

The standard installation works with the public Cozy service. Development on the local Pine pilot uses the adjacent terminal repository. [Run Pine locally](pine-local/README.md)

<a name="установка"></a>

## Installation

Clone this repository and run the commands from its root. Use Node.js 24 or later.

```sh
git clone https://github.com/akoziy98/cozy-trading-agent.git
cd cozy-trading-agent
npm ci
checkout="$(pwd -P)"
```

Run `npm test` to verify the installation against simulated Cozy and Bybit services.

Save the [environment template](.env.example) to a private file outside this repository. The commands below preserve an existing file.

```sh
mkdir -p "$HOME/.config/cozy"
profile="$HOME/.config/cozy/profile.env"
if [ ! -e "$profile" ]; then
  (umask 077; cp .env.example "$profile")
fi
chmod 600 "$profile"
```

Sign in to Cozy and open **Profile → AI agent**. Add the account token to `profile.env` as `COZY_MCP_TOKEN`. For the public service, set `COZY_API_ORIGIN=https://cozy.marketmaking.tech` without a path. Register the MCP server with absolute paths to Node.js, the environment file, and the script. [Connect MCP](references/setup.md)

Local analysis uses the existing Codex sign-in. The optional model API observation adapter requires its own API URL, model name, and provider key. [Observation adapter](agent-runtime/README.md#adapter-contract)

If the skill is missing from Codex, link the repository using the commands below. The link is optional for MCP and the runtime.

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s "$checkout" "${CODEX_HOME:-$HOME/.codex}/skills/cozy-trading-agent"
```

Invoke the skill as `$cozy-trading-agent`. For another compatible client, use its method for loading a skill directory. A separate skill reviews completed trades. [Trade review](skills/analyze_trades/SKILL.md)

## Getting started

| Goal | Requirements | Guide |
| --- | --- | --- |
| Set up the terminal, widgets, screeners, and a strategy | A Cozy account token and profile MCP | [Setup](references/setup.md) |
| Check a strategy and see a journal entry in Cozy | The same token and the algorithm UUID in observation MCP | [First observation cycle](references/observation.md) |
| Observe continuously or run a clean comparison | The local observer from this checkout, a signed-in Codex instance, and an algorithm in observation mode | [Observation](references/observation.md) · [Clean comparison](references/token-efficiency.md) |
| Read Pine values with the browser closed | The pilot engine build and indicators selected in the strategy | [Local Pine](pine-local/README.md) |
| Read positions, open orders, and PnL through MCP | An optional read-only Bybit key for an MCP account snapshot | [Account access](references/trading.md#connect-read-only-account-access) |
| Connect the trading runtime | The same Cozy token, a saved Bybit connection, owner approval, and published risk limits | [Trading runtime](references/trading.md) |
| Allow an agent to add to its own position | A compatible runtime and explicit limits in the active revision | [Scale into positions](references/trading.md#scale-into-positions) |

Start in observation mode and check the active revision and the journal. To evaluate the decision module against a live screener, use [shadow mode](agent-runtime/decisions/README.md), which leaves Cozy and exchange orders untouched. In trading mode, `run.mjs` can submit real orders after confirming approval and risk limits. Use `--check-connection` to check the connection on its own.

## Migrate an existing installation

The canonical path is `${checkout}/agent-runtime/`. If your configuration points to a separate adjacent `agent-runtime` checkout, update the absolute script paths in your MCP configuration and launch commands. Update `COZY_RUNTIME_ADAPTER` as well if it points to the old copy.

Keep the existing private `profile.env` and state directory. The default state path is `~/.config/cozy/runtimes/<UUID>`. Keep the existing value of `COZY_RUNTIME_STATE_DIR` if it is set. Once you verify the paths, you can archive the old copy. The configuration takes effect at the next launch. Run one runtime per algorithm and keep profiles, state, logs, and keys out of Git.

## Documentation languages

English is the default at the existing paths. Russian translations sit beside them as `*.ru.md`. When you change instructions, update both versions in the same pull request.

## License

Cozy Trading Agent code and documentation are available under the [MIT License](LICENSE). Third-party dependencies have their own licenses.
