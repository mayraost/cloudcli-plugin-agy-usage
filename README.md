# Antigravity Usage — CloudCLI Plugin

Shows live **Google Antigravity (`agy`)** plan limits (both **Gemini Models** and **Claude and GPT models**) and 30-day local token/cost history in a CloudCLI tab.

## Features

- **Live plan limits** via `agy usage --json`:
  - Separate cards for **Gemini Models** and **Claude and GPT models**
  - 5-hour session and weekly limit gauges (`% used`, `% left`, reset countdown)
  - Cached for 2 minutes; manual refresh button (`?refresh=1`, 5s cooldown)
- **30-day history** from `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` and `conversation_summaries.db`:
  - Total tokens, output tokens, estimated cost, and session count
  - Interactive 30-day daily token bar chart
  - Breakdowns by provider (`Gemini` vs `Claude`), model, and workspace project

## Installation

Open **Settings > Plugins** in CloudCLI UI, paste this repository's URL, and click **Install**:

```text
https://github.com/mayraost/cloudcli-plugin-agy-usage
```

Or install manually:

```bash
git clone https://github.com/mayraost/cloudcli-plugin-agy-usage.git ~/.claude-code-ui/plugins/cloudcli-plugin-agy-usage
cd ~/.claude-code-ui/plugins/cloudcli-plugin-agy-usage
npm install && npm run build
```

## How it works

The backend subprocess (`dist/server.js`) exposes two endpoints via CloudCLI's RPC proxy:

- `GET /live` — executes `agy usage --json` (cached 2 minutes; `?refresh=1` with 5s cooldown) and parses the returned `Gemini Models` and `Claude and GPT models` quota groups.
- `GET /history?days=30` — scans local Antigravity transcripts under `~/.gemini/antigravity-cli/brain/` (cached by file mtime, deduped by step) and maps workspace project names via `node:sqlite` from `conversation_summaries.db`. Requires Node 22+ (`node:sqlite`).

Both sections load and fail independently.

## Development

```bash
npm install
npm test
npm run lint
npm run build
```

## License

MIT
