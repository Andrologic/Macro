import { describe, expect, it } from 'bun:test';
import {
  CONVERSATION_ATTACHMENT_ACCEPT,
  ConversationAttachmentError,
  MAX_CONVERSATION_ATTACHMENT_FILE_BYTES,
  MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES,
  prepareConversationAttachments,
  persistConversationAttachments,
  validateImageAttachments,
  imageDataUrlByteLength,
} from './conversationFileAttachments';

describe('conversationFileAttachments', () => {
  it('uses the original byte count for images already in the composer', () => {
    const prefix = 'data:image/png;base64,';
    expect(imageDataUrlByteLength(prefix + 'YQ==')).toBe(1);
    expect(imageDataUrlByteLength(prefix + 'YWI=')).toBe(2);
    expect(imageDataUrlByteLength(prefix + 'YWJj')).toBe(3);
  });
  it('keeps the picker formats aligned with supported code and text files', () => {
    expect(CONVERSATION_ATTACHMENT_ACCEPT).toContain('.tsx');
    expect(CONVERSATION_ATTACHMENT_ACCEPT).toContain('.toml');
    expect(CONVERSATION_ATTACHMENT_ACCEPT).toContain('application/json');
  });

  it('distinguishes same-name files and excludes absolute and traversal paths', async () => {
    const files = ['Demo/src/index.ts', 'Demo/tests/index.ts', '/private/index.ts', 'C:/private/index.ts', '../index.ts']
      .map(value => Object.defineProperty(new File(['file'], 'index.ts'), 'webkitRelativePath', { value }));
    const prepared = await prepareConversationAttachments(files);
    expect(prepared.map(file => file.fileName)).toEqual([
      'Demo/src/index.ts', 'Demo/tests/index.ts', 'index.ts', 'index.ts', 'index.ts',
    ]);
  });

  it('rejects an oversized file before reading any content', async () => {
    let sliceCalls = 0;
    const file = {
      name: 'huge.md',
      type: 'text/markdown',
      size: MAX_CONVERSATION_ATTACHMENT_FILE_BYTES + 1,
      slice: () => {
        sliceCalls += 1;
        return new Blob();
      },
    } as File;

    await expect(prepareConversationAttachments([file])).rejects.toMatchObject({
      code: 'file_too_large',
      fileName: 'huge.md',
    });
    expect(sliceCalls).toBe(0);
  });

  it('rejects the cumulative quota before reading selected files', async () => {
    let sliceCalls = 0;
    const file = {
      name: 'remaining.txt',
      type: 'text/plain',
      size: 32,
      slice: () => {
        sliceCalls += 1;
        return new Blob();
      },
    } as File;

    await expect(prepareConversationAttachments([file], {
      existingBytes: MAX_CONVERSATION_ATTACHMENT_TOTAL_BYTES - 16,
    })).rejects.toMatchObject({ code: 'total_too_large' });
    expect(sliceCalls).toBe(0);
  });

  it('rejects binary content after sampling and before reading the complete file', async () => {
    let fullReadStarted = false;
    const file = new File(['prefix\0binary', 'a'.repeat(8192)], 'disguised.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => {
        fullReadStarted = true;
        return Promise.resolve(new ArrayBuffer(0));
      },
    });

    await expect(prepareConversationAttachments([file])).rejects.toMatchObject({ code: 'binary_content' });
    expect(fullReadStarted).toBe(false);
    await expect(prepareConversationAttachments([new File(['a\0b'], 'tiny.txt')]))
      .rejects.toMatchObject({ code: 'binary_content' });
  });

  it.each([5, 8])('reads a %i KiB attachment only once', async (size) => {
    const content = 'a'.repeat(size * 1024);
    const file = new File([content], 'notes.txt');
    const reads: number[] = [];
    const trackReads = (blob: Blob) => {
      const read = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = () => {
        reads.push(blob.size);
        return read();
      };
      return blob;
    };
    trackReads(file);
    const slice = file.slice.bind(file);
    file.slice = (...args) => trackReads(slice(...args));

    const [attachment] = await prepareConversationAttachments([file]);
    expect(attachment?.content).toBe(content);
    expect(reads).toEqual([file.size]);
  });

  it('preserves file order and content when reusing complete samples', async () => {
    const prepared = await prepareConversationAttachments([
      new File(['# Notes\nMacro'], 'notes.md', { type: 'text/markdown' }),
      new File(['export const ok = true;'], 'sample.ts', { type: 'text/typescript' }),
    ]);

    expect(prepared.map((attachment) => attachment.fileName)).toEqual(['notes.md', 'sample.ts']);
    expect(prepared[0]?.content).toBe('# Notes\nMacro');
    expect(prepared[1]?.content).toBe('export const ok = true;');
  });

  it('accepts UTF-8 characters split across the sample boundary and rejects later binary data', async () => {
    const content = 'a'.repeat(8191) + 'é';
    expect((await prepareConversationAttachments([new File([content], 'utf8.txt')]))[0]?.content).toBe(content);
    await expect(prepareConversationAttachments([
      new File(['a'.repeat(8192) + '\0'], 'late-binary.txt'),
    ])).rejects.toMatchObject({ code: 'binary_content' });
  });

  it('reports exactly the files persisted before a storage failure and stops the batch', async () => {
    const prepared = await prepareConversationAttachments(['one.txt', 'two.txt', 'three.txt'].map(
      (name) => new File(['content'], name),
    ));
    const attempted: string[] = [];
    await expect(persistConversationAttachments(prepared, 'conversation', async (citation) => {
      attempted.push(citation.title);
      if (citation.title === 'two.txt') throw new Error('disk full');
      return citation.title;
    })).rejects.toMatchObject({ savedNames: ['one.txt'], failedName: 'two.txt' });
    expect(attempted).toEqual(['one.txt', 'two.txt']);
  });

  it('keeps homonymous files on distinct persisted paths', async () => {
    const prepared = await prepareConversationAttachments([
      new File(['first body'], 'duplicate.txt'),
      new File(['second body'], 'duplicate.txt'),
    ]);
    const persisted: Array<{ title?: string; path?: string }> = [];

    const ids = await persistConversationAttachments(prepared, 'conversation', async (citation) => {
      persisted.push(citation);
      return `citation-${persisted.length}`;
    });

    expect(ids).toEqual(['citation-1', 'citation-2']);
    expect(persisted.map((citation) => citation.title)).toEqual([
      'duplicate.txt',
      'duplicate.txt',
    ]);
    expect(new Set(persisted.map((citation) => citation.path)).size).toBe(2);
  });

  it('rejects image type spoofing and quotas before full image reads', async () => {
    await expect(validateImageAttachments([new File(['not a png'], 'test.png', { type: 'image/png' })], 0, 0))
      .rejects.toBeInstanceOf(ConversationAttachmentError);
    await expect(validateImageAttachments([new File([], 'test.png', { type: 'image/png' })], 10, 0))
      .rejects.toMatchObject({ code: 'too_many_files' });
  });
});
