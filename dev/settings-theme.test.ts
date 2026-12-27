import { expect, test } from 'bun:test';
import { ESLint } from 'eslint';

test('settings subcomponents reject fixed colors without blocking layout or theme tokens', async () => {
  const eslint = new ESLint();
  const filePath = 'src/components/settings/views/SkillCard.tsx';
  const fixed = [
    'border-l-red-500', 'from-amber-500', 'divide-red-500', 'bg-[rgb(1,2,3)]',
    'text-[color:#fff]', 'ring-offset-blue-500', 'dark:text-green-400',
  ];
  const source = [
    ...fixed.map((value, index) => `const element${index} = <div className="${value}" />;`),
    'const template = `bg-amber-100 ${extra}`;',
    'const valid = "border-x-2 border-spacing-2 outline-offset-2 bg-background/80 text-[color:rgb(var(--control-heading))]";',
  ].join('\n');
  const [result] = await eslint.lintText(source, { filePath });
  expect(result.messages.filter(message => message.ruleId === 'no-restricted-syntax')
    .map(message => message.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});
