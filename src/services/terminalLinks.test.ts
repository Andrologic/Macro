import { expect, it, mock } from 'bun:test';
import { detectTerminalLinksInLine, terminalPreviewAddress } from './terminalLinks';

it('recognizes IPv4, IPv6 and wildcard development servers without consuming terminal punctuation', () => {
  const open = mock((_url: string) => undefined);
  const links = detectTerminalLinksInLine('Try (localhost:4173/), 127.0.0.2:3000/page, [::1]:4000 or http://0.0.0.0:9000.', 7, open);
  expect(links?.map(link => link.text)).toEqual(['localhost:4173/', '127.0.0.2:3000/page', '[::1]:4000', 'http://0.0.0.0:9000']);
  for (const link of links!) link.activate(new window.MouseEvent('click'), link.text);
  expect(open.mock.calls.map(([url]) => terminalPreviewAddress(url))).toEqual([
    'http://localhost:4173/', 'http://127.0.0.2:3000/page', 'http://[::1]:4000/', 'http://localhost:9000/',
  ]);
});

it('limits the Operate route to local web previews and preserves exact OSC 8 destinations', () => {
  expect(terminalPreviewAddress('https://0.0.0.0:8080/a?b=c!')).toBe('https://localhost:8080/a?b=c!');
  for (const value of ['https://example.com', 'https://localhost.example.com', 'file:///path',
    'http://user@localhost:80/', 'http://localhost/', 'https://tauri.localhost/', 'not a URL']) {
    expect(terminalPreviewAddress(value)).toBeNull();
  }
});
