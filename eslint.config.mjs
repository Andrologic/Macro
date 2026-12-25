import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const fixedSettingsColor = '/(text|bg|border|ring|fill|stroke|outline)-(black|white|[a-z]+-[0-9]+|\\[#)/';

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
    files: [
      'src/components/settings/SettingsSectionHeader.tsx',
      'src/components/settings/views/**/*View.tsx',
    ],
    // These older views still use fixed status colors. Remove each exception when migrating it.
    ignores: ['src/components/settings/views/{Notifications,Pilot,Skills,Tools}View.tsx'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: `Literal[value=${fixedSettingsColor}], TemplateElement[value.raw=${fixedSettingsColor}]`,
        message: 'Use semantic theme colors for settings controls and labels.',
      }],
    },
  },
);
