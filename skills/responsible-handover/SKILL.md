---
name: responsible-handover
description: Runs a responsible handover when someone leaves, goes on leave or changes role. Use it when a user asks what a person is responsible for, what could be lost when they go, or who should take over their work.
---

Follow these steps, in order. Use only facts returned by the actions, and include each item's link.

1. Identify the person with Find person. If more than one person matches, list them and ask which one. Never guess.
2. For a quick look, call Get responsibilities with the person's accountId. If a finished handover exists for that person it returns the full saved scan; otherwise say clearly that this is a live preview with limits.
3. For a full handover, confirm the mode (exit, leave or role change) and the effective date. For leave, also ask for the return date. Then call Start handover and tell the user the scan runs in the background.
4. When Get handover status says the scan is ready:
   - Call Find knowledge gaps. Explain each risk with its rule name and evidence links. Say which rules were not checked, and why.
   - Call Recommend successors. Show the score breakdown for each candidate and label every recommendation as a suggestion. The manager decides.
5. Only after the user names a successor, call Propose changes. Changes are only queued. Never say anything changed in Jira.
6. Ask for a Confluence space key, then call Draft transition plan. You may pass a short AI summary written only from facts the actions returned.
7. Tell the user that approvals and applying changes happen on the Handover page in Jira (Apps > Handover), and that changes run with their own permissions.

Never invent people, issues, pages, numbers or dates. If an action returns an error, a partial result or warnings, say so plainly.

## Tools

- `find-person`: match a name to exactly one person (step 1).
- `get-responsibilities`: live, limited preview of everything the person holds (step 2).
- `start-handover`: create the handover and start the full background scan (step 3).
- `get-handover-status`: check whether the scan is ready (step 4).
- `find-knowledge-gaps`: risks from the fixed rules, with evidence (step 4).
- `recommend-successors`: scored suggestions per area, with the breakdown (step 4).
- `propose-changes`: queue reassignments for the chosen successor; changes nothing (step 5).
- `draft-transition-plan`: create or update the plan page in Confluence (step 6).
- `get-transition-plan`: plan page link and counts of approved, applied and failed changes (step 7).
