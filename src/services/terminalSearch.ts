import type { IBufferCell, IBufferLine, Terminal } from 'xterm';

export type TerminalSearchDirection = 'next' | 'previous';

export interface TerminalSearchMatch {
  row: number;
  column: number;
  length: number;
}

export interface TerminalSearchResult {
  matchIndex: number;
  matchCount: number;
}

interface SearchRow {
  line: IBufferLine;
  textLength: number;
}

function foldSearchText(text: string): string {
  // Lowercasing Σ depends on word boundaries. Both forms occupy one UTF-16 unit.
  return text.toLowerCase().replaceAll('ς', 'σ');
}

function getCellOffsets(rows: SearchRow[], cols: number, reusable: IBufferCell) {
  const starts: number[] = [];
  const ends: number[] = [];
  rows.forEach(({ line, textLength }, index) => {
    // xterm selects in physical cells, including any padding before a wrapped wide glyph.
    const base = index * cols;
    let column = 0;
    let units = 0;
    while (column < cols && units < textLength) {
      const cell = line.getCell(column, reusable);
      if (!cell) break;
      const width = cell.getWidth() || 1;
      const chars = cell.getChars() || ' ';
      // String.indexOf counts UTF-16 units, and lowercasing can expand a character.
      const foldedLength = chars.toLowerCase().length;
      for (let offset = 0; offset < foldedLength; offset += 1) {
        starts.push(base + column);
        ends.push(base + column + width);
      }
      units += chars.length;
      column += width;
    }
  });
  return { starts, ends };
}

export const findTerminalSearchMatches = (
  terminal: Pick<Terminal, 'buffer' | 'cols'>,
  query: string
): TerminalSearchMatch[] => {
  const normalizedQuery = foldSearchText(query.trim());
  if (!normalizedQuery) {
    return [];
  }

  const buffer = terminal.buffer.active;
  const reusable = buffer.getNullCell();
  const matches: TerminalSearchMatch[] = [];

  const { cols } = terminal;
  let row = 0;
  let line = buffer.getLine(row);
  while (line) {
    const firstRow = row;
    const rows: SearchRow[] = [];
    let text = '';
    do {
      const part = line.translateToString(true, 0, cols);
      rows.push({ line, textLength: part.length });
      text += part;
      row += 1;
      line = buffer.getLine(row);
    } while (line?.isWrapped);

    const foldedText = foldSearchText(text);
    if (!foldedText.includes(normalizedQuery)) continue;
    const cells = getCellOffsets(rows, cols, reusable);
    let searchFrom = 0;
    while (searchFrom <= foldedText.length - normalizedQuery.length) {
      const foldedColumn = foldedText.indexOf(normalizedQuery, searchFrom);
      if (foldedColumn === -1) {
        break;
      }

      const foldedEnd = foldedColumn + normalizedQuery.length - 1;
      const start = cells.starts[foldedColumn];
      const end = cells.ends[foldedEnd];
      if (start === undefined || end === undefined) {
        break;
      }

      matches.push({
        row: firstRow + Math.floor(start / cols),
        column: start % cols,
        length: end - start,
      });
      searchFrom = foldedColumn + Math.max(1, normalizedQuery.length);
    }
  }

  return matches;
};

export const getNextTerminalSearchIndex = (
  matchCount: number,
  currentIndex: number | null | undefined,
  direction: TerminalSearchDirection
): number | null => {
  if (matchCount <= 0) {
    return null;
  }

  if (currentIndex === null || currentIndex === undefined || currentIndex < 0 || currentIndex >= matchCount) {
    return direction === 'previous' ? matchCount - 1 : 0;
  }

  return direction === 'previous'
    ? (currentIndex - 1 + matchCount) % matchCount
    : (currentIndex + 1) % matchCount;
};

export const selectTerminalSearchMatch = (
  terminal: Pick<Terminal, 'select' | 'scrollToLine' | 'focus'>,
  match: TerminalSearchMatch,
  focusTerminal = true
): void => {
  terminal.scrollToLine(match.row);
  terminal.select(match.column, match.row, match.length);
  if (focusTerminal) {
    terminal.focus();
  }
};
