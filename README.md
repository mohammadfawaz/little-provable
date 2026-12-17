# Little Provable

Little Provable gives you a local dashboard for GitHub pull requests, project issues, and Codex activity. Use Overview for a list of your projects or switch to the Village to explore them on a map.

## Start the app

Install Node.js 22 or later and run these commands in the repository directory.

```sh
npm ci
npm start
```

Open [Little Provable](http://127.0.0.1:4173/). The server listens on the loopback interface. Run it on the computer where you use GitHub and Codex.

## Configure your workspace

Open **Workspace settings** to name your workspace and add up to nine repositories. Use the format `owner/repository` or enter the GitHub repository URL. Select **Save workspace**. The app saves your settings outside the repository in `~/.local/share/little-workspace/workspace.json` by default.

To configure the app from JSON, copy [workspace.example.json](workspace.example.json) to that location or set `LITTLE_WORKSPACE_CONFIG` to another local file. An empty object (`{}`) opens setup. To configure projects directly, set `name` to your workspace name and `repositories` to an array of GitHub repository names.

| Field | Purpose |
| --- | --- |
| `projectNames` | Object that maps `owner/repository` to the name shown in the workspace. |
| `reviewOrganization` | GitHub organization to include when the app looks up your review requests. |
| `linear` | Object with `workspace`, `team`, and optional `repositoryTeams`. Set it to `null` to leave Linear unconfigured. |
| `meetingSources` | Object that maps `owner/repository` to a vault-relative `folder` and optional `titleFilter` for project notes. |
| `obsidianVault` | Absolute path to your local Obsidian vault. Leave it empty if you do not import or read meeting notes. |
| `liveAgents` | Set to `true` to show compatible local Codex Desktop sessions and make the stop control available. |

Each key in `repositoryTeams` is an `owner/repository` name. Each value is the Linear team key for that repository.

| Environment variable | Purpose |
| --- | --- |
| `LITTLE_WORKSPACE_PORT` | Local HTTP port. The default is `4173`. |
| `LITTLE_WORKSPACE_DATA_DIR` | Directory for local settings, caches, and chat history. |
| `LITTLE_WORKSPACE_CONFIG` | Path to a local JSON file. By default, the file is `workspace.json` in the data directory. |
| `XDG_DATA_HOME` | Parent directory for `little-workspace` when you do not set `LITTLE_WORKSPACE_DATA_DIR`. |
| `OBSIDIAN_VAULT` | Optional path that takes precedence over `obsidianVault`. |

## Connect your accounts

- Install GitHub CLI and run `gh auth login` to read GitHub data and use GitHub actions.
- Install Codex CLI and run `codex login` to use Codex reviews, drafts, summaries, and chats.
- Configure the Linear, Google Calendar, Google Docs, or Gmail connectors in Codex to enable their matching features.

After you add a project, the app checks GitHub and tries to load your schedule and inbox through Codex. Sign in through the CLIs or connectors. Keep account credentials out of your workspace JSON. GitHub actions use the signed-in account. Review publication, workflow approval, merges, and draft pull requests can change GitHub when you start those actions in the app.

Settings, caches, review results, and chat history can contain repository or account data. Keep the app's data directory outside your checkout.

## Development

Run `npm test` to build the TypeScript and run the tests. Install Google Chrome to run the browser tests.
