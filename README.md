# Handover

Handover is an Atlassian Forge app for when someone leaves, goes on leave or changes role. It finds everything the person is responsible for across Jira, Jira Service Management and Confluence, shows what could be lost, recommends successors with evidence, writes a transition plan page in Confluence, and changes nothing until a person approves.

**Install link:** [Install Handover on your site](https://developer.atlassian.com/console/install/fa4c2d16-3b12-48b3-af8a-7f59b4bd6702?signature=AYABeHRGJa4lqpydmkRlKIiAovcAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBSQqGOE8C2%2BXDyIjFmbb6TwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDDowtt5InvbT4xOsigIBEIA7GAqtKyRMTAfYxPXNdQK1Uxxt0SSBqBbKJkaG%2Fqjl7dkTGO1hex0S8XLlWWSG%2BnL1Cc%2BeErBV%2FNZfH3YAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgE88mqus6LexYhVkAqHyUwbAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMJP4t5iUHzijRYvf5AgEQgDt%2BVXWwaAJaN5Q%2F%2FqkTUt6zZub4BykksYMAYn64hlhZ6CA4ELYo4gXogLSDZ952uXikX9yfxpfTmZyghAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEARXfpbeZzSv6t%2BXXVxc%2Bx7sAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyEyMTXjRKvqx0klicCARCAO%2BPqFdGVO3wu4Z0H%2BkbdD%2BVxY1iwsPuLIrMyC%2F61YQldfuorpsdXytgkoHSeGqNcHTsFTtnwNs65j3RnAgAAAAAMAAAQAAAAAAAAAAAAAAAAAGP714tfSJDSQyavAnBQLJf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADI2rWfZvznoBLNm6s%2B%2B4%2F01hQAmrQX96g5jOijnlZ%2BhnnJ5hZgcUOS1%2FClZfjXIKu8RWq%2FoRZYkM4i9ORYy4e6ghGw%3D&product=confluence&product=jira) (Jira and Confluence)

## Screenshots

| Overview | Risks |
|---|---|
| ![Overview: 149 responsibilities and 6 risks](docs/screenshots/1-overview.png) | ![Risks with evidence](docs/screenshots/2-risks.png) |
| **Successors** | **Plan and changes** |
| ![Successor scores explained point by point](docs/screenshots/3-successors.png) | ![Approve, apply and the Confluence plan page](docs/screenshots/4-plan-and-changes.png) |

**Rovo agent**

<img src="docs/screenshots/5-rovo-agent.png" alt="Handover Agent in Rovo Chat answering with the plan status" width="380">

## What it does

1. **Inventory.** Reads the person's assigned and reported issues, approvals, filters, dashboards, project and component leads, and owned Confluence pages. Each item is a fact read from Jira or Confluence.
2. **Risks.** Seven fixed rules (R1 to R7) flag work that could be lost, such as high-priority work only this person touches, waiting approvals, or projects where they are the only lead. Each risk links to its evidence. R7 (watchers) is shown as "not evaluated" because there is no API for it.
3. **Successors.** For each area, people are ranked by a visible score: shared items, recent activity, same team (Teamwork Graph), permission to be assigned, and a penalty for overload. Every point in the score is explained. Automation accounts are left out.
4. **Plan and changes.** Choosing a successor proposes issue reassignments and filter owner changes. Everything else becomes a manual checklist. You approve or reject each change, and approved changes run as you, with your permissions. Every step is written to an audit log.
5. **Leave mode.** When the person returns, Handover proposes handing back only what it moved. The hand-back also needs approval.
6. **Rovo.** A Rovo agent with actions to find gaps, recommend successors, propose changes and draft the plan page. A Rovo skill and MCP tools expose the read actions, with an open-source skill for outside MCP clients in `skills/handover-mcp/SKILL.md`. Any text written by AI is labelled as AI.
   - The agent reuses the saved handover for a person instead of starting a new scan, and answers with counts first, then the risks and their evidence links, then who could take over. It never changes Jira by itself: proposed changes still need approval in the app.
   - Outside MCP clients reach the app through its Confluence installation, which has separate storage. So after each scan or decision, Handover keeps a short, size-capped copy of each handover in Forge app properties on the Jira site, and the MCP tools read that copy. This needs no extra permissions and no outside network access. If a copy has to be shortened, it says so.

## How it works

```
Jira page (Custom UI)  ──resolver──►  start handover ──► async event queue
                                                          │
                                                          ▼
                                     scan as the manager (asUser): Jira, JSM, Confluence
                                                          │
                                                          ▼
                    rules engine: inventory ─► risks R1–R7 ─► successor scores (+ Teamwork Graph)
                                                          │
                                                          ▼
                         Forge storage: snapshot, analysis, changes, audit log
                          │                    │                        │
                          ▼                    ▼                        ▼
             approve ─► apply as the user   Confluence plan page   Rovo agent + actions + skill
                                                                        │
                                                                        ▼
                                                    MCP tools (rovo:mcp), via a size-capped copy
```

- **Pure engine.** Risks, scoring and change planning live in `src/engine/` as plain TypeScript with no Forge imports, so they are unit tested directly (`test/`).
- **Background scan.** `src/scan/` runs the scan through a Forge queue, saves results in chunks and records every step in the audit log.
- **One rule for access.** `src/access.ts` decides who may see or act on a handover; the UI resolvers, Rovo actions and MCP copy all use it.

## Safety

- Read first: nothing is written until a person approves it.
- Each handover is visible only to the manager who started it, or to a Jira admin. The same rule applies in the app, in Rovo and through MCP.
- Each approved change runs once. A failed change is recorded, and the others continue.
- "Close and delete data" removes stored data and keeps the audit log.
- Runs on Atlassian: no data leaves Atlassian, and no external services are used.

## Install (judges)

**You need:** an Atlassian Cloud site where you are a site admin, with Jira and Confluence. A free developer site works, and Jira Service Management is optional. Approvals are read only when it is present. Rovo is needed only for the chat agent.

1. Open the [install link](https://developer.atlassian.com/console/install/fa4c2d16-3b12-48b3-af8a-7f59b4bd6702?signature=AYABeHRGJa4lqpydmkRlKIiAovcAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBSQqGOE8C2%2BXDyIjFmbb6TwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDDowtt5InvbT4xOsigIBEIA7GAqtKyRMTAfYxPXNdQK1Uxxt0SSBqBbKJkaG%2Fqjl7dkTGO1hex0S8XLlWWSG%2BnL1Cc%2BeErBV%2FNZfH3YAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgE88mqus6LexYhVkAqHyUwbAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMJP4t5iUHzijRYvf5AgEQgDt%2BVXWwaAJaN5Q%2F%2FqkTUt6zZub4BykksYMAYn64hlhZ6CA4ELYo4gXogLSDZ952uXikX9yfxpfTmZyghAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEARXfpbeZzSv6t%2BXXVxc%2Bx7sAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyEyMTXjRKvqx0klicCARCAO%2BPqFdGVO3wu4Z0H%2BkbdD%2BVxY1iwsPuLIrMyC%2F61YQldfuorpsdXytgkoHSeGqNcHTsFTtnwNs65j3RnAgAAAAAMAAAQAAAAAAAAAAAAAAAAAGP714tfSJDSQyavAnBQLJf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADI2rWfZvznoBLNm6s%2B%2B4%2F01hQAmrQX96g5jOijnlZ%2BhnnJ5hZgcUOS1%2FClZfjXIKu8RWq%2FoRZYkM4i9ORYy4e6ghGw%3D&product=confluence&product=jira). Choose your site and install the app for **Jira**, then use the same link again for **Confluence**. Accept the requested permissions.
2. In Jira, open **Apps → Handover**. A first-time page shows a short "Try it in one minute" guide.
3. Choose **Start a handover**. Pick a person who has work on the site (someone assigned to several issues gives the richest result), a mode (exit, leave or role change) and the dates.
4. Wait for the scan to finish. It runs in the background, and the page updates by itself.
5. Look through the tabs:
   - **Overview:** a one-line summary, counts and risks.
   - **Inventory:** every item, with its role and link.
   - **Risks:** rules R1 to R7, each with its evidence.
   - **Successors:** up to 3 people per area, with a score you can read point by point. Choose one, or set a default for every area.
   - **Plan and changes:**
     - Approve or reject each proposed change, then **Apply approved changes**. Changes run as you.
     - Enter a Confluence space key and create the plan page.
     - In leave mode, **Propose hand-back** returns only what the app moved.
   - **Audit:** every step, with who did it and when.
6. Optional, **Rovo**: open Rovo Chat, choose **Handover Agent** and ask "What would we lose if someone on my team left?".
7. Optional, **MCP**: open Handover in Jira once (this makes the MCP copy). An admin turns on *Expose tools to MCP-compatible apps* for every Handover row, both Jira and Confluence (Atlassian Administration > Apps > Sites > your site > Connected apps > handover > Details). Then add `https://mcp.atlassian.com/forge/fa4c2d16-3b12-48b3-af8a-7f59b4bd6702` to any MCP client and sign in. See `skills/handover-mcp/SKILL.md`.
8. To clean up, use **Close and delete data** on a handover, or uninstall the app.

Nothing changes in Jira or Confluence until you approve it.

## Built with

- Atlassian Forge (Node.js 24 runtime, Runs on Atlassian), Custom UI with React 19, Vite and Atlaskit
- Jira, Jira Service Management and Confluence REST APIs, called as the user
- Teamwork Graph (team membership for successor scores)
- Rovo agent, Rovo actions and a Rovo skill; the same actions exposed as MCP tools
- Forge Key-Value Storage, Forge async events (background scans)
- TypeScript and Vitest (unit and property-based tests with fast-check)

## Develop

Requirements: Node.js 24 and the Forge CLI.

```bash
npm install
(cd ui && npm install && npm run build)
npm test
forge deploy -e development
forge install -e development -s <your-site>.atlassian.net -p Jira
```

## Licence

MIT. Copyright (c) 2026 Shehar Bano.
