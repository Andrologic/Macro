import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Match color utilities, not layout classes such as border-x-2 or outline-offset-2.
const fixedSettingsColor = /(?:text|bg|border(?:-[xytrblse])?|divide|ring(?:-offset)?|fill|stroke|outline|from|via|to|shadow|decoration|placeholder|caret|accent)-(?:black|white|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]+|\[(?:color:)?(?:#|(?:rgba?|hsla?|oklch|oklab|lab|lch)\((?!var\()))/;

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      '.worktrees/**',
      '.macro/**',
      '.playwright-cli/**',
      '.vite/**',
      '.demo-vite-cache/**',
      '*.bun-build',
      'coverage/**',
      'tmp/**',
      'src-tauri/target/**',
      'src-tauri/gen/**',
    ],
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.bun,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      'no-case-declarations': 'off',
      'prefer-const': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/incompatible-library': 'off',
    },
  },
  {
    files: ['src/components/settings/**/*.{ts,tsx}', 'src/services/mcp/display.ts'],
    ignores: ['**/*.{test,spec}.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: `Literal[value=${fixedSettingsColor}], TemplateElement[value.raw=${fixedSettingsColor}]`,
        message: 'Use semantic theme colors for settings controls and labels.',
      }],
    },
  },
);
