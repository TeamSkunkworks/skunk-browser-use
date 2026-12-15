import globals from 'globals';
import security from 'eslint-plugin-security';
import { BRIDGE_SHARED_SOURCES } from './extension/build-constants.js';

const relative = String.raw`^(?:\.\.?/)+`;
const parentRelative = String.raw`^(?:(?:\./)*\.\./)+(?:\./)*`;
const sharedSources = BRIDGE_SHARED_SOURCES.map((name) => RegExp.escape(name)).join('|');
const extensionBridge = {
  regex: `${relative}bridge(?:/|$)`,
  message: 'Chrome MV3 extensions cannot import files from bridge/.',
};
const extensionNode = {
  regex: '^node:',
  message: 'Chrome MV3 extensions cannot import Node.js built-ins.',
};
const extensionEntrypoints = {
  regex: `${parentRelative}(?:background|sidepanel)\\.js$`,
  message: 'Extension modules cannot import background.js or sidepanel.js entrypoints.',
};
const agentLayer = {
  regex: `${parentRelative}(?:connection|history|schedule|ui)(?:/|$)`,
  message: 'extension/agent/ modules cannot import from connection/, history/, schedule/, or ui/.',
};
const sharedLayer = {
  regex: `${parentRelative}(?:agent|connection|history|mcp|schedule|settings|ui)(?:/|$)`,
  message: 'extension/shared/ modules can only import from shared/ or locales/.',
};
const bridgeExtension = {
  regex: `${relative}extension(?:$|/(?!(?:${sharedSources})$))`,
  message: 'Bridge can only import shared extension modules listed in BRIDGE_SHARED_SOURCES.',
};

function restrictDynamicImports(...patterns) {
  return ['error', ...patterns.map(({ regex, message }) => {
    const match = `/${regex.replaceAll('\\/', '\\x2f').replaceAll('/', '\\x2f')}/`;
    return {
      selector: `ImportExpression:matches([source.value=${match}], [source.type="TemplateLiteral"][source.expressions.length=0][source.quasis.0.value.cooked=${match}])`,
      message,
    };
  })];
}

function restrictImports(...patterns) {
  return {
    'no-restricted-imports': ['error', { patterns: patterns.map((pattern) => ({ ...pattern, caseSensitive: true })) }],
    'no-restricted-syntax': restrictDynamicImports(...patterns),
  };
}

export default [
  {
    files: ['bridge/**/*.js', 'extension/**/*.js', 'scripts/**/*.js', 'test/**/*.js'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node, chrome: 'readonly' },
    },
    plugins: {
      security,
    },
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
      'security/detect-bidi-characters': 'error',
      'security/detect-buffer-noassert': 'error',
      'security/detect-child-process': 'error',
      'security/detect-disable-mustache-escape': 'error',
      'security/detect-eval-with-expression': 'error',
      'security/detect-invisible-characters': 'error',
      'security/detect-new-buffer': 'error',
      'security/detect-no-csrf-before-method-override': 'error',
      'security/detect-non-literal-fs-filename': 'off',
      'security/detect-non-literal-regexp': 'warn',
      'security/detect-non-literal-require': 'error',
      'security/detect-object-injection': 'off',
      'security/detect-possible-timing-attacks': 'warn',
      'security/detect-pseudoRandomBytes': 'error',
      'security/detect-unsafe-regex': 'warn',
    },
  },
  {
    files: ['test/**/*.js'],
    rules: {
      'security/detect-eval-with-expression': 'off',
    },
  },
  {
    files: ['extension/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNode),
  },
  {
    files: ['extension/build-identity.js'],
    rules: {
      'no-restricted-syntax': restrictDynamicImports(extensionBridge, {
        ...extensionNode,
        regex: '^node:(?!(?:crypto|fs|path|url)$)',
      }),
    },
  },
  {
    files: ['extension/{connection,history,locales,mcp,schedule,settings,ui}/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNode, extensionEntrypoints),
  },
  {
    files: ['extension/agent/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNode, extensionEntrypoints, agentLayer),
  },
  {
    files: ['extension/shared/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNode, extensionEntrypoints, sharedLayer),
  },
  {
    files: ['bridge/**/*.js'],
    rules: restrictImports(bridgeExtension),
  },
];
