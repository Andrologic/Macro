const previewRows = 100;
const previewColumns = 40;

/** Read a bounded preview and leave irregular or malformed data to the text view. */
export function readResourceTable(source: string, separator: "," | ";" | "\t") {
  let end = source.length;
  while (source[end - 1] === "\r" || source[end - 1] === "\n") end--;
  const text = source.slice(source.startsWith("\uFEFF") ? 1 : 0, end);
  const field = new RegExp(`"((?:[^"]|"")*)"|([^"${separator}\\r\\n]*)`, "y");
  const rows: string[][] = [];
  let row: string[] = [];
  let offset = 0;
  while (offset <= text.length) {
    field.lastIndex = offset;
    const value = field.exec(text);
    if (!value) return null;
    row.push(value[1]?.replaceAll('""', '"') ?? value[2]);
    if (row.length > previewColumns) return null;
    offset = field.lastIndex;
    if (text[offset] === separator) {
      offset++;
      continue;
    }

    if (offset !== text.length && text[offset] !== "\n" && text[offset] !== "\r") return null;
    if (row.length !== (rows[0]?.length ?? row.length) || row.length < 2) return null;
    rows.push(row);
    if (text[offset] === "\r" && text[offset + 1] === "\n") offset++;
    offset++;
    if (offset >= text.length || rows.length > previewRows) {
      return { header: rows[0], rows: rows.slice(1), truncated: offset < text.length };
    }
    row = [];
  }
  return null;
}
