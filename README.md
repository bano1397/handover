# Handover

Handover is an Atlassian Forge app for when someone leaves, goes on leave or changes role. It finds everything the person is responsible for across Jira, Jira Service Management and Confluence, shows what could be lost, recommends successors with evidence, writes a transition plan page in Confluence, and changes nothing until a person approves.

## What it does

1. **Inventory.** Reads the person's assigned and reported issues, approvals, filters, dashboards, project and component leads, and owned Confluence pages. Each item is a fact read from Jira or Confluence.
2. **Risks.** Seven fixed rules (R1 to R7) flag work that could be lost, such as high-priority work only this person touches, waiting approvals, or projects where they are the only lead. Each risk links to its evidence. R7 (watchers) is shown as "not evaluated" because there is no API for it.
3. **Successors.** For each area, people are ranked by a visible score: shared items, recent activity, same team (Teamwork Graph), permission to be assigned, and a penalty for overload. Every point in the score is explained. Automation accounts are left out.
4. **Plan and changes.** Choosing a successor proposes issue reassignments and filter owner changes. Everything else becomes a manual checklist. You approve or reject each change, and approved changes run as you, with your permissions. Every step is written to an audit log.
5. **Leave mode.** When the person returns, Handover proposes handing back only what it moved. The hand-back also needs approval.
6. **Rovo.** A Rovo agent with actions to find gaps, recommend successors, propose changes and draft the plan page. A Rovo skill and MCP tools expose the read actions. Any text written by AI is labelled as AI.

## Safety

- Read first: nothing is written until a person approves it.
- Each approved change runs once. A failed change is recorded, and the others continue.
- "Close and delete data" removes stored data and keeps the audit log.
- Runs on Atlassian: no data leaves Atlassian, and no external services are used.

## Install (judges)

1. Open the install link from the Devpost page and install it on a Jira and Confluence site.
2. In Jira, open **Apps → Handover** and choose **Start a handover**.
3. Pick a person, a mode (exit, leave or role change) and the dates, then wait for the scan.
4. Look through the tabs: Overview, Inventory, Risks, Successors, Plan and changes, Audit.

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
