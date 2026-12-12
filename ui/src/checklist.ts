// Turns the change list into a CSV checklist people can paste into a sheet or a ticket.
export interface ChecklistRow {
  itemRef: string; title: string; url: string; kind: string; task?: string; handBack?: boolean;
  to?: { name: string }; status: string; result?: string;
}

const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function checklistCsv(rows: ChecklistRow[]): string {
  const head = ['Item', 'Title', 'Change', 'To', 'Status', 'Note', 'Link'];
  const lines = rows.map((c) => {
    const change = c.kind === 'reassign' ? 'Reassign issue' : c.kind === 'filterOwner' ? 'Change filter owner' : c.task ?? 'Manual task';
    const item = c.itemRef.includes(':') ? c.itemRef.slice(c.itemRef.indexOf(':') + 1) : c.itemRef;
    return [item, c.title, change + (c.handBack ? ' (hand-back)' : ''), c.to?.name ?? '', c.status, c.status === 'failed' ? c.result ?? '' : '', c.url].map(cell).join(',');
  });
  return [head.join(','), ...lines].join('\n');
}
