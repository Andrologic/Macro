import { expect, mock, spyOn, test } from 'bun:test';
import type { Terminal } from 'xterm';
import { findTerminalSearchMatches, selectTerminalSearchMatch } from './terminalSearch';

async function withTerminal(cols: number, output: string, check: (terminal: Terminal) => void) {
  const canvas = spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  try {
    const { Terminal } = await import('xterm');
    const terminal = new Terminal({ cols, rows: 4 });
    try {
      await new Promise<void>(resolve => terminal.write(output, resolve));
      check(terminal);
    } finally {
      terminal.dispose();
    }
  } finally {
    canvas.mockRestore();
  }
}

test('selects by terminal cell width after wide and combined characters', async () => {
  await withTerminal(40, '界target e\u0301 界 🙂', terminal => {
    expect(findTerminalSearchMatches(terminal, 'target')).toEqual([{ row: 0, column: 2, length: 6 }]);
    expect(findTerminalSearchMatches(terminal, '界')).toEqual([
      { row: 0, column: 0, length: 2 },
      { row: 0, column: 11, length: 2 },
    ]);
    expect(findTerminalSearchMatches(terminal, 'e\u0301')).toEqual([{ row: 0, column: 9, length: 1 }]);
    expect(findTerminalSearchMatches(terminal, '🙂')).toEqual([{ row: 0, column: 14, length: 1 }]);
  });
});

test('matches across soft wraps only and selects the physical span', async () => {
  await withTerminal(10, '12345678abcdef\r\n12345678ab\r\ncdef', terminal => {
    const matches = findTerminalSearchMatches(terminal, 'ABCD');
    expect(matches).toEqual([{ row: 0, column: 8, length: 4 }]);
    expect(findTerminalSearchMatches(terminal, 'cdef')).toEqual([
      { row: 1, column: 0, length: 4 },
      { row: 3, column: 0, length: 4 },
    ]);
    const selection = { scrollToLine: mock(), select: mock(), focus: mock() };
    selectTerminalSearchMatch(selection, matches[0], false);
    expect(selection.scrollToLine).toHaveBeenCalledWith(0);
    expect(selection.select).toHaveBeenCalledWith(8, 0, 4);
    expect(selection.focus).not.toHaveBeenCalled();
  });
});

test('counts wide glyph padding and maps expanded lowercase text across multiple wraps', async () => {
  await withTerminal(5, '123a界İbcdef', terminal => {
    expect(findTerminalSearchMatches(terminal, 'a界İbcd')).toEqual([{ row: 0, column: 3, length: 8 }]);
    expect(findTerminalSearchMatches(terminal, 'bcde')).toEqual([{ row: 1, column: 3, length: 4 }]);
  });
});

test('matches both Greek sigma forms at and across a soft wrap', async () => {
  await withTerminal(5, 'ΑΒΓΟΣΑ\r\nος', terminal => {
    const matches = [
      { row: 0, column: 3, length: 2 },
      { row: 2, column: 0, length: 2 },
    ];
    expect(findTerminalSearchMatches(terminal, 'ΟΣ')).toEqual(matches);
    expect(findTerminalSearchMatches(terminal, 'οσ')).toEqual(matches);
    expect(findTerminalSearchMatches(terminal, 'ςα')).toEqual([{ row: 0, column: 4, length: 2 }]);
  });
});
