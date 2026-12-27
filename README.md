# PI Planner (White-Label Sandbox Edition)

Organization-neutral, sandbox-only edition of PI Planner for program increment (PI) planning, stage suggestions, capacity modeling, dependency review, and companion tooling.

All bundled data — teams, users, stories, baskets, sprint schedules, Jira custom field IDs, and companion samples — is fictional and safe for standalone demos, evaluation, and customization.

## Quick Start

Requires Python 3.11+ (standard library only for the core server).

```powershell
py -3 app/server.py
```

By default `app/org-config.json` sets `"sandboxOnly": true`, so `app/server.py` starts in `--edition sandbox` mode and serves the app at:

```text
http://127.0.0.1:30
```

Opening the site launches directly into **Sandbox Mode** with live Jira and Confluence traffic disabled. On Windows, you can also run `Start PI Planner 5.bat local` (or `Start PI Planner 5.bat desktop` for the Electron shell).

Default sample owner: `alex.morgan`  
Sample users: `alex.morgan`, `jordan.lee`, `sam.taylor`, `maya.patel`, `liam.chen`, `nina.brooks`

## Configuration

Central white-label configuration lives in [app/org-config.json](app/org-config.json) and is loaded by [app/org_config.py](app/org_config.py).

| Key | Default | Purpose |
| --- | --- | --- |
| `orgName` / `orgShortName` | `"PI Planner"` / `"Northstar"` | Display branding across UI and templates |
| `sandboxOnly` | `true` | Forces offline sandbox mode and disables live Jira/Confluence endpoints |
| `jiraBaseUrl` | `"https://jira.example.com"` | Placeholder Jira base URL |
| `confluenceBaseUrl` | `"https://confluence.example.com"` | Placeholder Confluence base URL |
| `teamPrefix` | `"team-"` | Prefix stripped when displaying team names |
| `lineOrder` / `lineColors` | `Platform`, `Payments`, `Channels`, `Data` | Portfolio line ordering and chart colors |
| `defaultBasket` / `secondaryBasket` | `"2603"` / `"2604"` | Default planning baskets (`ASSET-1001`, `ASSET-1002`) |
| `scheduleFile` | `"basket_schedule.json"` | Sprint stage calendar file in `app/` |
| `defaultOwners` | `["alex.morgan"]` | Default owner account(s) |
| `customFields` | `customfield_10101`..`customfield_10132` | Neutral Jira custom field ID mappings |

Environment variable overrides supported by `app/org_config.py`:

- `PI_PLANNER_ORG_CONFIG` — path to an alternate `org-config.json`
- `PI_PLANNER_ORG_NAME` — override `orgName`
- `PI_PLANNER_TEAM_PREFIX` — override `teamPrefix`
- `PI_PLANNER_DEFAULT_BASKET` / `PI_PLANNER_DEFAULT_BASKET_LABEL` — override default basket
- `PI_PLANNER_JIRA_URL` / `PI_PLANNER_CONFLUENCE_URL` — override placeholder service URLs
- `PI_PLANNER_SANDBOX_ONLY` — toggle sandbox-only mode (`true`/`false`/`1`/`0`)

## Sample Teams & Baskets

Catalog file: [app/resource_catalog.json](app/resource_catalog.json) (12 sample teams across 4 lines):

| Line | Teams |
| --- | --- |
| `Platform` | `team-Framework`, `team-A-Platform`, `team-PlatformTest` |
| `Payments` | `team-Payments`, `team-A-Payments`, `team-PaymentsTest` |
| `Channels` | `team-WebPortal`, `team-MobileApp`, `team-ApiGateway`, `team-BackOffice` |
| `Data` | `team-Analytics`, `team-DataTest` |

Planning baskets and schedules:

- Primary basket: `2603` (`ASSET-1001`), stages `2603-01`..`2603-08` in [app/basket_schedule.json](app/basket_schedule.json)
- Secondary basket: `2604` (`ASSET-1002`)
- Jira field catalog fixture: [app/jira_field_catalog.json](app/jira_field_catalog.json) (`customfield_10101`..`customfield_10132`)

## Companion Modules

- **`desktop/`** — Windows launcher menu and Electron desktop wrapper (`desktop/electron/main/server.js` defaults to `--edition sandbox`).
- **`jarvis/`** — Embedded assistant workspace with simulation fixtures (`DEV-1001`..`DEV-1006`), bilingual English/Persian support, benchmarks, and unit tests.
- **`chrome-extension/`** — Manifest V3 read-only Jira story viewer targeting `https://jira.example.com/*` by default (customize `content_scripts[0].matches` in `chrome-extension/manifest.json`). Uses pinned IDs from `app/org-config.json`.
- **`automation/`** — Remote list and on-call Excel/email preparation scripts configured with placeholder paths (`C:\SampleShares\APM\...`), `manager@example.com`, release `2603`, and the 12 sample teams.
- **`packaging/`** — Full and temporary ZIP snapshot builders (`build_full.py`, `build_temporary.py`, `verify_temporary.py`) bundling `org-config.json` and `basket_schedule.json`.
- **`tools/`** — Test runner (`tools/run_tests.py`) and read-only stage-plan export utilities (`tools/stage-plan-export/`).

## Running Tests

Run the full test runner (Python unit tests, Node `*.test.cjs` tests, Jarvis tests, and the zero-leak white-label audit; optional Playwright tests skip when `playwright` is absent):

```powershell
py -3 -B tools/run_tests.py
```

Run the permanent repo-wide zero-leak audit gate directly:

```powershell
py -3 -m unittest tests/test_whitelabel_audit.py
```

Run Jarvis unit tests directly:

```powershell
py -3 -B tools/run_tests.py --only jarvis
```

Syntax-check modified JavaScript or Python files:

```powershell
node --check desktop/electron/main/main.js desktop/electron/main/server.js chrome-extension/core.js tools/stage-plan-export/plan_from_export.cjs
py -3 -m py_compile automation/oncall_onsite_with_archive.py automation/remote_list.py packaging/build_full.py packaging/build_temporary.py packaging/verify_temporary.py tools/stage-plan-export/export_stage_plan_input.py
```

## Notes

- Base release metadata lives in [app/release.json](app/release.json) (`1.33.0`). Unreleased changes are recorded in [changelog/unreleased.md](changelog/unreleased.md).
- Restart the Python server (`app/server.py`) after editing Python modules or `app/org-config.json`, and hard-refresh browser tabs (`Ctrl+F5`) after editing frontend assets.
