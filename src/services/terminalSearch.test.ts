import { expect, spyOn, test } from 'bun:test';
import { findTerminalSearchMatches } from './terminalSearch';

test('selects by terminal cell width after wide and combined characters', async () => {
  const canvas = spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  try {
    const { Terminal } = await import('xterm');
    const terminal = new Terminal({ cols: 40, rows: 4 });
    try {
      await new Promise<void>(resolve => terminal.write('界target e\u0301 界 🙂', resolve));
      expect(findTerminalSearchMatches(terminal, 'target')).toEqual([{ row: 0, column: 2, length: 6 }]);
      expect(findTerminalSearchMatches(terminal, '界')).toEqual([
        { row: 0, column: 0, length: 2 },
        { row: 0, column: 11, length: 2 },
      ]);
      expect(findTerminalSearchMatches(terminal, 'e\u0301')).toEqual([{ row: 0, column: 9, length: 1 }]);
      expect(findTerminalSearchMatches(terminal, '🙂')).toEqual([{ row: 0, column: 14, length: 1 }]);
    } finally {
      terminal.dispose();
    }
  } finally {
    canvas.mockRestore();
  }
});
