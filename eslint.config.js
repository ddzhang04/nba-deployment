import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

export default [
  { ignores: ['dist'] },
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // Best-effort localStorage / scroll calls are allowed to fail silently.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]' }],
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  {
    // Set at build time in vite.config.js.
    files: ['src/**/*.{js,jsx}'],
    languageOptions: { globals: { __APP_VERSION__: 'readonly', __DATA_VERSION__: 'readonly' } },
  },
  {
    files: ['api/**/*.js', 'scripts/**/*.{js,mjs}', '**/*.config.js'],
    languageOptions: { globals: globals.node },
  },
]
