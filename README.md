<h1 align="center">App Store Optimization CLI</h1>

<p align="center">
  <img src="./assets/app-icon/aso-icon-readme.png" alt="ASO icon" width="132" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/aso-cli"><img src="https://img.shields.io/npm/v/aso-cli" alt="npm version" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License: MIT" /></a>
  <a href="https://www.npmjs.com/package/aso-cli"><img src="https://img.shields.io/node/v/aso-cli" alt="Node.js" /></a>
  <a href="https://github.com/semihcihan/App-Store-Optimization-CLI/actions/workflows/ci.yml"><img src="https://github.com/semihcihan/App-Store-Optimization-CLI/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
</p>

Research ASO keywords, inspect competition, and manage results from one local-first CLI.

[Visit the ASO CLI website](https://asocli.com/).

## What Is It?

- Fast, free keyword research and visibility tracking
- Keyword scoring with popularity + difficulty + brand classification in one command
- Local ASO dashboard for reviewing keyword/app data
- MCP tool (`aso_evaluate_keywords`) for agent workflows and automated keyword research

<h3 align="center">ASO Dashboard</h3>

<p align="center">
  <img src="./cli/dashboard-ui/public/dashboard.jpg" alt="ASO dashboard" title="ASO Dashboard" width="900" />
</p>

<h3 align="center">MCP</h3>

The dashboard keywords shown above were discovered and added automatically by an agent using the MCP tool.

<p align="center">
  <img src="./cli/dashboard-ui/public/mcp.jpg" alt="ASO MCP workflow" width="900" />
</p>

## Install

```bash
npm install -g aso-cli
```

Note: requires Node.js `>=18.14.1`.

## Apple Search Ads Setup

ASO commands require Apple Search Ads setup.

### Prerequisites

- App Store Connect account
- App ID of a published app you can access
- No campaign creation required
- No billing information required

### Setup

1. Create/sign in: https://searchads.apple.com
   - If your country is not available during signup, select `United States`.
2. Open Apple Search Ads Advanced: https://searchads.apple.com/advanced
3. Click your account name in the top-left corner.
4. Under Campaign Groups, click Settings.
5. Click Link Accounts.
6. Select your App Store Connect account and save.
   - If this is your first time using Apple Search Ads, you will usually have only one campaign group.
7. Copy an App ID from your App Store URL (number after `id`)
   Example App Store URL:
   ```text
   https://apps.apple.com/us/app/example-app/id123456789
   ```
   App ID is `123456789` in this example.
8. Run `aso auth` and complete Apple ID + password + 2FA in terminal

Notes:

- You may see a missing billing information warning; this can be safely ignored.
- Ensure all campaign groups are linked to a valid App Store Connect account.
- [Troubleshoot App Store Connect account linking](https://ads.apple.com/app-store/help/get-started/0012-link-app-store-connect-accounts)

## Quick Start

```bash
# Authenticate once
aso auth

# Fetch keyword metrics
aso keywords "meditation,sleep sounds,white noise"

# Open dashboard
aso
```

Keyword search updates the table after a short pause in typing. You can use Prev and Next while keyword adds, saves, or refreshes are running.

Use **Force Refresh** on more keyword rows while a selection is refreshing to queue them in the current dashboard tab. The progress message shows the active count, such as **Force refreshing 3 keywords**, and appends the queued count when there is one. Each batch takes up to 100 waiting keywords across apps from one storefront. Selections added during an active batch can fill the batches that follow.

When Apple asks the dashboard to retry later, background refresh shows the resume time and automatically picks up the deferred keywords. You can stop it in Settings. If any keywords still fail, the dashboard shows how many refreshed and how many failed.

If Force Refresh or background refresh fails, the table keeps showing the last saved metrics. Use **Refresh failed keywords** to try again. If a keyword has never had a difficulty score, the table shows **Calculating...** while it waits and `-` if the lookup fails.

Refresh results appear in bold. A mixed result such as **Refreshed 3 keywords. 2 failed.** shows successful updates in green and failures in red. Skipped keywords appear in neutral text. If every lookup fails, the message gives the failure count once.

Use the Popularity and Difficulty filter menus to apply a preset or edit the custom threshold at the top of each menu. Clicking a saved custom number applies it immediately and keeps the menu open for editing. Enter a whole number from 0 to 100, then press Enter or click outside to apply it. Press Esc to discard an edit. Entering a preset applies it and keeps the saved custom value. Custom values are available the next time you open the dashboard in the same browser.

## Command Reference

| Command                         | What it does                                            |
| ------------------------------- | ------------------------------------------------------- |
| `aso`                           | Starts the local dashboard (default command)            |
| `aso keywords "k1,k2,k3"`       | Fetches keyword popularity/difficulty and prints JSON   |
| `aso keywords "k1,k2" --stdout` | Machine-readable mode for automation/agents              |
| `aso auth`                      | Reauthenticates Apple Search Ads session                |
| `aso reset-credentials`         | Clears saved credentials/cookies                        |
| `aso --primary-app-id <id>`     | Sets primary App ID used for popularity requests        |

If ASO cannot save your Primary App ID, check write access to the database file and its parent directory. The default file is `~/.aso/aso-db.sqlite`. To use another location, set `ASO_DB_PATH` to a writable file path before retrying. A new database starts empty. Changing the path does not move your existing data.

### Supported flags

- `--country <code>`: currently `US` only
- `--primary-app-id <id>`: saved locally for future runs
- `--min-popularity <number>`: filters out low-popularity keywords before enrichment
- `--max-difficulty <number>`: filters out high-difficulty keywords after enrichment
- `--app-id <id>`: associates keywords to this local app id (default: `research`)
- `--exclude-existing`: skips keywords already associated with the target app/country before evaluation
- `--no-associate`: skips app-keyword association writes for the current `aso keywords` run

Association behavior for `aso keywords`:
- Association writes happen only after a successful command return.
- Without filters, requested keywords are associated.
- With `--min-popularity` and/or `--max-difficulty`, only accepted `items` are associated.
- With `--exclude-existing`, already associated keywords are returned in `filteredOut` with `reason="already_associated"` and are not re-associated.
- With `--no-associate`, no association write occurs.

## Output Example (`aso keywords "meditation"`)

````json
{
  "items": [
    {
      "keyword": "meditation",
      "popularity": 45,
      "difficultyScore": 62,
      "minDifficultyScore": 38,
      "isBrandKeyword": false
    }
  ],
  "failedKeywords": [],
  "filteredOut": []
}
````

## `--stdout` Contract

`aso keywords "<comma-separated-keywords>" --stdout` is the machine-readable contract.

- Success: exit code `0`, `stdout` contains exactly one JSON object with:
  - `items`
  - `failedKeywords`
  - `filteredOut`
- Failure: exit code `!= 0`, `stdout` contains exactly one JSON object with:
  - `error.code` (`CLI_VALIDATION_ERROR` or `CLI_RUNTIME_ERROR`)
  - `error.message`
  - optional `error.help`
- In `--stdout` mode, CLI logs and prompts are kept off `stdout` so parsers can read one JSON payload safely.

Failure example:

````json
{
  "error": {
    "code": "CLI_RUNTIME_ERROR",
    "message": "Primary App ID is missing. Run 'aso --primary-app-id <id>' or run 'aso' in a terminal to set it, then retry this command with --stdout."
  }
}
````

## MCP

This package also installs `aso-mcp` with tool: `aso_evaluate_keywords`.

`aso_evaluate_keywords` runs `aso keywords ... --stdout` with default filters:
- `minPopularity = 6` when omitted; accepts explicit values from `0` to `100`
- `maxDifficulty = 70`
- `excludeExisting = false`; set `true` to return only keywords not already associated with the target app/country

MCP returns only accepted rows (`keyword`, `popularity`, `difficulty`, `minDifficultyScore`, `isBrandKeyword`).

Example MCP config:

```json
{
  "mcpServers": {
    "aso": {
      "command": "aso-mcp"
    }
  }
}
```

## Current Scope

- Storefront support: `US`
- Multi-storefront support is planned

## Project Docs

- Contribution guide: [CONTRIBUTING.md](CONTRIBUTING.md)
