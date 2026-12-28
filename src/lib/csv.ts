function cell(value: string | number | null) {
  let text = String(value ?? '');
  // Excel runs a cell that starts with one of these as a formula, so make it plain text.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function csvFile(name: string, columns: string[], rows: (string | number | null)[][]) {
  const lines = [columns.join(','), ...rows.map((row) => row.map(cell).join(','))];
  return new Response(`\uFEFF${lines.join('\r\n')}\r\n`, {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` },
  });
}
