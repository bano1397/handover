---
name: handover-mcp
description: Answers "what would we lose if this person left?" from any MCP client connected to the Handover app's Atlassian MCP server. Read-only. Use it when a user asks what someone is responsible for in Jira, Jira Service Management or Confluence, what risks a handover found, or who could take over.
---

This skill is for MCP clients outside Rovo (for example an IDE or desktop assistant) that are connected to the Atlassian MCP server with the Handover app installed. Every tool here is read-only. Nothing in Jira or Confluence changes.

## Connect

1. A site or org admin turns on **Expose tools to MCP-compatible apps** in Atlassian Administration: Apps > Sites > your site > Connected apps > handover > Details > Tools. Turn it on for every Handover row (the app is listed once per Atlassian app it is installed in).
2. Add this server to your MCP client (streamable HTTP): `https://mcp.atlassian.com/forge/fa4c2d16-3b12-48b3-af8a-7f59b4bd6702`
3. Sign in when the client asks, pick your site and accept. The client then lists the 6 tools below.

## Steps

1. **Find the person.** Call `find-person` with the name. If more than one person matches, list them and ask which one. Never guess.
2. **Quick look.** Call `get-responsibilities` with the accountId. Say that this is a live preview with limits, and that a full scan is started from the Handover page in Jira (Apps > Handover).
3. **Existing handover.** Call `get-handover-status`. If a scan is ready:
   - Call `find-knowledge-gaps`. Explain each risk with its rule (R1 to R7), severity and evidence links, and say which rules were not checked.
   - Call `recommend-successors`. Show each candidate's score breakdown line by line. Call them suggestions: the manager decides.
   - Call `get-transition-plan` for the plan page link and the change counts.
4. **To act**, send the user to the Handover page in Jira. Changes are approved and applied there, with the user's own permissions, and every step is audited.

## Rules

- Use only facts the tools return, and include each item's link.
- Never invent people, issues, pages, numbers or dates.
- If a tool returns an error, a partial result or warnings, say so plainly.
- Label any summary you write yourself as AI-written.

## Tools

| Tool | Returns |
|---|---|
| `find-person` | Matching users: accountId, display name, active |
| `get-responsibilities` | Live preview of issues, approvals, filters, dashboards, leads and pages the person holds |
| `get-handover-status` | Status and scan progress of a handover (latest if no id) |
| `find-knowledge-gaps` | Risks from fixed rules R1 to R7, with evidence |
| `recommend-successors` | Up to 3 scored candidates per area, with the points breakdown |
| `get-transition-plan` | Plan page link, chosen successors, change counts |

## Example questions

- "What is <name> responsible for?"
- "What would we lose if <name> left? Show the high risks."
- "Who could take over the <project key> project, and why?"

Licence: MIT, same as the Handover app.
