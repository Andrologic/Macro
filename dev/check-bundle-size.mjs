import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

// Optional fresh-build directory for the performance runner; the budgets are identical.
const ASSETS_DIR = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../dist/assets/', import.meta.url));

const BUDGETS = [
  // Match Vite's 1,200 kB warning threshold for the app entry bundles.
  { name: 'entry', pattern: /^(?:index|main)-.*\.js$/, limitBytes: 1_200_000 },
  { name: 'native-client', pattern: /^nativeClient-.*\.js$/, limitBytes: 830_000 },
  { name: 'pilot-desktop', pattern: /^macroPilotDesktop-.*\.js$/, limitBytes: 651_000 },
  { name: 'max-chunk', pattern: /\.js$/, limitBytes: 600_000, exclude: /^(?:index|main|nativeClient|macroPilotDesktop)-.*\.js$/ },
  // With Connect dialogs loaded on demand, the chat pane measures 208,876 B.
  { name: 'chat-zone', pattern: /^ChatZone-.*\.js$/, limitBytes: 211_000 },
  // Develop measured TaskQueue at 63,040 B; retain a 160 B margin.
  { name: 'task-queue', pattern: /^TaskQueue-.*\.js$/, limitBytes: 63_200 },
  { name: 'markdown-rich-content', pattern: /^MarkdownRichContent-.*\.js$/, limitBytes: 70_000 },
  // With the private input copy, the locales measure 162,042 B (es),
  // 165,851 B (de), 166,735 B (fr), 169,969 B (ko), and 190,485 B (ja).
  // Keep about 1% headroom, with the shared fr/ko budget based on ko.
  { name: 'locale-fragment-es', pattern: /^es-.*\.js$/, limitBytes: 163_700 },
  { name: 'locale-fragment-de', pattern: /^de-.*\.js$/, limitBytes: 167_600 },
  { name: 'locale-fragment-fr-ko', pattern: /^(fr|ko)-.*\.js$/, limitBytes: 171_700 },
  { name: 'locale-fragment-ja', pattern: /^ja-.*\.js$/, limitBytes: 192_500 },
];

const formatKiB = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

const failures = [];
const assetFiles = readdirSync(ASSETS_DIR)
  .filter((fileName) => fileName.endsWith('.js'))
  .map((fileName) => {
    const file = statSync(join(ASSETS_DIR, fileName));
    if (!file.isFile() || file.size === 0) failures.push(`Invalid or empty JavaScript chunk: ${fileName}`);
    return { fileName, sizeBytes: file.size };
  });

for (const budget of BUDGETS) {
  const candidates = assetFiles.filter(({ fileName }) => {
    if (!budget.pattern.test(fileName)) {
      return false;
    }
    if (budget.exclude && budget.exclude.test(fileName)) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    if (budget.name === 'entry') failures.push('Missing built entry chunk');
    continue;
  }

  const oversizedCandidates = candidates
    .filter((candidate) => candidate.sizeBytes > budget.limitBytes)
    .sort((left, right) => right.sizeBytes - left.sizeBytes);

  for (const candidate of oversizedCandidates) {
    failures.push(
      `${budget.name}: ${candidate.fileName} is ${formatKiB(candidate.sizeBytes)} (limit ${formatKiB(budget.limitBytes)})`
    );
  }
}

if (failures.length > 0) {
  console.error('Bundle size validation failed:');
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exit(1);
}

console.log('Bundle size budgets passed.');
