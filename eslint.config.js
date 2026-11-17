import globals from 'globals';

export default [
  {
    files: ['bridge/**/*.js', 'extension/**/*.js', 'scripts/**/*.js', 'test/**/*.js'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node, chrome: 'readonly' },
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
    },
  },
];
