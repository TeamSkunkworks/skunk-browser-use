import fs from 'node:fs';
import { builtinModules } from 'node:module';
import js from '@eslint/js';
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
const extensionNonRelative = {
  regex: String.raw`^(?!\.\.?/)`,
  message: 'Chrome MV3 extensions must use relative imports.',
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
const bareNodeBuiltins = {
  regex: `^(?:${builtinModules.filter((name) => !name.startsWith('node:')).map((name) => RegExp.escape(name)).join('|')})$`,
  message: 'Node.js built-in imports must use the node: protocol.',
};
const legacyNodeAssert = {
  regex: '^node:assert$',
  message: 'Use node:assert/strict instead of legacy node:assert.',
};
const IMPORT_META_URL = 'MemberExpression[object.type="MetaProperty"][object.meta.name="import"][object.property.name="meta"][property.name="url"]';
const NEW_URL_IMPORT_META = `NewExpression[callee.name="URL"]:has(> ${IMPORT_META_URL})`;
const fileUrlToPathImportMeta = {
  selector: `CallExpression:matches([callee.name="fileURLToPath"], [callee.type="MemberExpression"][callee.property.name="fileURLToPath"]):has(> :matches(${IMPORT_META_URL}, ${NEW_URL_IMPORT_META}, MemberExpression[property.name="href"]:has(> ${NEW_URL_IMPORT_META})))`,
  message: 'Use import.meta.dirname or import.meta.filename instead of fileURLToPath(import.meta.url).',
};
const baseRestrictedSyntax = [fileUrlToPathImportMeta];

function dynamicImportRules(...patterns) {
  return patterns.map(({ regex, message }) => {
    const match = `/${regex.replaceAll('\\/', '\\x2f').replaceAll('/', '\\x2f')}/`;
    return {
      selector: `ImportExpression:matches([source.value=${match}], [source.type="TemplateLiteral"][source.expressions.length=0][source.quasis.0.value.cooked=${match}])`,
      message,
    };
  });
}

function restrictedSyntaxRules(...extraRules) {
  return ['error', ...baseRestrictedSyntax, ...extraRules];
}

function restrictImports(...patterns) {
  return {
    'no-restricted-imports': ['error', { patterns: patterns.map((pattern) => ({ ...pattern, caseSensitive: true })) }],
    'no-restricted-syntax': restrictedSyntaxRules(...dynamicImportRules(...patterns)),
  };
}

const ASYNC_SESSION_LIFECYCLE_FILES = [
  'bridge/backends/agent-session.js',
  'bridge/backends/agy-session.js',
  'bridge/backends/agent-backends.js',
  'bridge/backends/codex-backend.js',
  'bridge/core/session-registry.js',
];
const SYNC_FS_IMPORT_NAMES = Object.keys(fs).filter((name) => name.endsWith('Sync') && typeof fs[name] === 'function');
const SYNC_FS_IMPORT_MESSAGE = 'Active session lifecycle modules must use fs.promises instead of named synchronous fs imports.';

export default [
  {
    files: ['eslint.config.js', 'bridge/**/*.js', 'extension/**/*.js', 'scripts/**/*.js', 'test/**/*.js'],
    plugins: {
      security,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-restricted-syntax': restrictedSyntaxRules(),
      'no-control-regex': 'off',
      'no-extra-boolean-cast': 'off',
      'no-regex-spaces': 'off',
      'no-useless-assignment': 'off',
      'no-useless-escape': 'off',
      'prefer-object-has-own': 'error',
      'preserve-caught-error': 'off',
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
    files: ['eslint.config.js', 'bridge/**/*.js', 'scripts/**/*.js'],
    languageOptions: { globals: globals.node },
    rules: restrictImports(bareNodeBuiltins),
  },
  {
    files: ['test/**/*.js'],
    languageOptions: { globals: { ...globals.browser, ...globals.node, chrome: 'readonly' } },
    rules: {
      ...restrictImports(bareNodeBuiltins, legacyNodeAssert),
      'security/detect-eval-with-expression': 'off',
    },
  },
  {
    files: ['extension/**/*.js'],
    languageOptions: { globals: { ...globals.browser, chrome: 'readonly' } },
    rules: restrictImports(extensionBridge, extensionNonRelative),
  },
  {
    files: ['extension/build-identity.js'],
    rules: {
      'no-restricted-syntax': restrictedSyntaxRules(...dynamicImportRules(extensionBridge, {
        ...extensionNonRelative,
        regex: String.raw`^(?!\.\.?/|node:(?:crypto|fs|path)$)`,
      })),
    },
  },
  {
    files: ['extension/{connection,history,locales,mcp,schedule,settings,ui}/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNonRelative, extensionEntrypoints),
  },
  {
    files: ['extension/agent/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNonRelative, extensionEntrypoints, agentLayer),
  },
  {
    files: ['extension/shared/**/*.js'],
    rules: restrictImports(extensionBridge, extensionNonRelative, extensionEntrypoints, sharedLayer),
  },
  {
    files: ['bridge/**/*.js'],
    rules: restrictImports(bridgeExtension, bareNodeBuiltins),
  },
  {
    files: ASYNC_SESSION_LIFECYCLE_FILES,
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [bridgeExtension, bareNodeBuiltins].map((pattern) => ({ ...pattern, caseSensitive: true })),
        paths: [
          { name: 'node:fs', importNames: SYNC_FS_IMPORT_NAMES, message: SYNC_FS_IMPORT_MESSAGE },
        ],
      }],
    },
  },
];
