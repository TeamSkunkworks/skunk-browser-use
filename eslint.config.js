import globals from 'globals';
import { BRIDGE_SHARED_SOURCES } from './extension/build-constants.js';

const relative = String.raw`^(?:\.\.?/)+`;
const sharedSources = BRIDGE_SHARED_SOURCES.map((name) => RegExp.escape(name)).join('|');
const extensionBridge = {
  regex: `${relative}bridge(?:/|$)`,
  message: 'Chrome MV3 extensions cannot import files from bridge/.',
};
const extensionNode = {
  regex: '^node:',
  message: 'Chrome MV3 extensions cannot import Node.js built-ins.',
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
    rules: {
      'no-unused-vars': 'error',
      'no-undef': 'error',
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
    files: ['bridge/**/*.js'],
    rules: restrictImports(bridgeExtension),
  },
];
