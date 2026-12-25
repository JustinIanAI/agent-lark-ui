/**
 * Shared zero-dependency secret, credential, and leak pattern definitions
 * consumed by all repository hygiene and release-gate guards.
 *
 * Pure JavaScript (no imports). Every pattern and allowlist marker is
 * assembled from fragments so this module never contains a literal forbidden
 * token.
 */

function rule(name, re) {
  return Object.freeze({ name, re });
}

// --- Legacy repository markers (non-path) -----------------------------------

export const LEGACY_NON_PATH_PATTERNS = Object.freeze([
  rule('real_chat_id_fragment', new RegExp('oc_' + '6b00')),
  rule('real_user_id_fragment', new RegExp('ou_' + '7e71')),
  rule('personal_username', new RegExp('free' + 'cisco', 'i')),
  rule('legacy_router_name', new RegExp('OKR' + ' Router')),
  rule('legacy_service_reference', new RegExp('laun' + 'chd', 'i')),
  rule('bundle_id_reference', new RegExp('com' + '\\.orca', 'i')),
]);

// --- Host home paths (macOS, Linux, Windows) --------------------------------

export const MACOS_HOME_PATH_PATTERN = rule(
  'macos_home_path',
  new RegExp('/Us' + 'ers/'),
);

export const LINUX_HOME_PATH_PATTERN = rule(
  'linux_home_path',
  new RegExp('(?:^|[\\s`\'"(=])(?:/ho' + 'me/[A-Za-z0-9._-]+|/ro' + 'ot/)'),
);

export const WINDOWS_HOME_PATH_PATTERN = rule(
  'windows_home_path',
  new RegExp('[A-Za-z]:\\\\Us' + 'ers\\\\'),
);

export const HOST_HOME_PATH_PATTERNS = Object.freeze([
  MACOS_HOME_PATH_PATTERN,
  LINUX_HOME_PATH_PATTERN,
  WINDOWS_HOME_PATH_PATTERN,
]);

// Stricter host-path check used by C9 sign-off evidence sanitization.
export const STRICT_HOST_PATH_PATTERN = rule(
  'host_path',
  new RegExp(
    '(?:^|[\\s`\'"(])(?:/(?:' +
      'Us' +
      'ers|' +
      'ho' +
      'me|' +
      'ro' +
      'ot|private|var|opt|Volumes|tmp)/|[A-Za-z]:\\\\)',
  ),
);

// --- Generic Feishu / Lark identifiers --------------------------------------

export const FEISHU_APP_ID_PATTERN = rule(
  'feishu_app_id',
  new RegExp('\\bcl' + 'i_(?!x+\\b)(?:[0-9a-f]{12,}|[A-Za-z0-9]{16,})\\b', 'i'),
);

export const FEISHU_CHAT_ID_PATTERN = rule(
  'feishu_chat_id',
  new RegExp('\\bo' + 'c_[0-9a-f]{12,}\\b', 'i'),
);

export const FEISHU_USER_ID_PATTERN = rule(
  'feishu_user_id',
  new RegExp('\\bo' + 'u_[0-9a-f]{12,}\\b', 'i'),
);

export const FEISHU_MESSAGE_ID_PATTERN = rule(
  'feishu_message_id',
  new RegExp('\\bo' + 'm_[0-9a-f]{12,}\\b', 'i'),
);

export const FEISHU_ID_PATTERNS = Object.freeze([
  FEISHU_APP_ID_PATTERN,
  FEISHU_CHAT_ID_PATTERN,
  FEISHU_USER_ID_PATTERN,
  FEISHU_MESSAGE_ID_PATTERN,
]);

// --- Bearer tokens ----------------------------------------------------------

export const BEARER_TOKEN_PATTERN = rule(
  'bearer_token',
  new RegExp('\\bBea' + 'rer\\s+[A-Za-z0-9._~+\\/-]{20,}', 'i'),
);

export const BEARER_TOKEN_STRICT_PATTERN = rule(
  'bearer_token',
  new RegExp('\\bBea' + 'rer\\s+[A-Za-z0-9._~+\\/-]{8,}'),
);

export const BEARER_ANY_PATTERN = rule(
  'bearer',
  new RegExp('Bea' + 'rer\\s+'),
);

// --- Secret assignments & placeholders --------------------------------------

export const SECRET_ASSIGNMENT_PATTERN = rule(
  'secret_assignment',
  new RegExp(
    '\\b(?:LA' +
      'RK_APP_SECRET|FEI' +
      'SHU_APP_SECRET|AP' +
      'P_SECRET)\\s*[=:]\\s*["\']?([A-Za-z0-9._-]{16,})["\']?',
  ),
);

export const SECRET_ASSIGNMENT_STRICT_PATTERN = rule(
  'secret_assignment',
  new RegExp(
    '\\b(?:LA' +
      'RK_APP_SECRET|FEI' +
      'SHU_APP_SECRET|AP' +
      'P_SECRET)\\s*=\\s*["\']?(?!<|\\.\\.\\.|your|[A-Z_]+=)([A-Za-z0-9._-]{8,})',
  ),
);

export function isPlaceholderSecretValue(value) {
  if (typeof value !== 'string') return false;
  if (/^x+$/i.test(value)) return true;
  if (/^your_/i.test(value)) return true;
  if (/example/i.test(value)) return true;
  if (value === 'your_app_secret_here') return true;
  return false;
}

// --- Feishu webhook URLs ----------------------------------------------------

export const FEISHU_WEBHOOK_URL_PATTERN = rule(
  'feishu_webhook_url',
  new RegExp('https://open\\.fei' + 'shu\\.cn/open-apis/bot/v2/ho' + 'ok/[A-Za-z0-9_-]{8,}'),
);

export const FEISHU_WEBHOOK_PREFIX_PATTERN = rule(
  'webhook_url',
  new RegExp('https://open\\.fei' + 'shu\\.cn/open-apis/bot/v2/ho' + 'ok/'),
);

// --- PEM private key headers ------------------------------------------------

export const PEM_PRIVATE_KEY_PATTERN = rule(
  'pem_private_key',
  new RegExp('-----BEG' + 'IN (?:[A-Z0-9]+ )*PRI' + 'VATE KEY-----'),
);

// --- Release-gate sentinel marker -------------------------------------------

export const SENTINEL_SECRET_PATTERN = rule(
  'sentinel_secret',
  new RegExp('secret-' + 'sentinel', 'i'),
);

// --- Composite rule sets per guard ------------------------------------------

export const CHECK_LEAKS_RULES = Object.freeze([
  ...LEGACY_NON_PATH_PATTERNS,
  ...HOST_HOME_PATH_PATTERNS,
  ...FEISHU_ID_PATTERNS,
  BEARER_TOKEN_PATTERN,
  SECRET_ASSIGNMENT_PATTERN,
  FEISHU_WEBHOOK_URL_PATTERN,
  PEM_PRIVATE_KEY_PATTERN,
]);

export const TARBALL_SECRET_PATTERNS = Object.freeze([
  ...FEISHU_ID_PATTERNS,
  BEARER_TOKEN_PATTERN,
  ...HOST_HOME_PATH_PATTERNS,
  FEISHU_WEBHOOK_URL_PATTERN,
  PEM_PRIVATE_KEY_PATTERN,
]);

export const DOCS_ONBOARDING_SECRET_PATTERNS = Object.freeze([
  ...FEISHU_ID_PATTERNS,
  BEARER_TOKEN_PATTERN,
  FEISHU_WEBHOOK_URL_PATTERN,
  PEM_PRIVATE_KEY_PATTERN,
]);

export const C9_EVIDENCE_PATTERNS = Object.freeze([
  ...FEISHU_ID_PATTERNS,
  SENTINEL_SECRET_PATTERN,
  BEARER_ANY_PATTERN,
  FEISHU_WEBHOOK_PREFIX_PATTERN,
  PEM_PRIVATE_KEY_PATTERN,
  STRICT_HOST_PATH_PATTERN,
]);

export const RELEASE_DOCS_SANITIZATION_PATTERNS = Object.freeze([
  SECRET_ASSIGNMENT_STRICT_PATTERN,
  SENTINEL_SECRET_PATTERN,
  BEARER_TOKEN_STRICT_PATTERN,
  ...FEISHU_ID_PATTERNS,
  FEISHU_WEBHOOK_PREFIX_PATTERN,
  PEM_PRIVATE_KEY_PATTERN,
  ...HOST_HOME_PATH_PATTERNS,
]);

// --- Explicit, narrow allowlist for verified synthetic test fixtures --------
// Entries match exact (file, rule, value) tuples so real credentials placed in
// the same files or elsewhere in the repository are still flagged.

function allow(file, ruleName, value) {
  return Object.freeze({ file, rule: ruleName, value });
}

export const CHECK_LEAKS_ALLOWLIST = Object.freeze([
  allow('test/bridge-local-hitl.test.mjs', 'secret_assignment', 'super-secret-value'),
  allow('test/bridge-recall.test.mjs', 'secret_assignment', 'app-secret-value'),
  allow('test/bridge-reliability.test.mjs', 'secret_assignment', 'app-secret-value'),
  allow('test/cli-inbox.test.mjs', 'secret_assignment', 'cli-secret-sentinel'),
  allow('test/cli-onboarding.test.mjs', 'feishu_chat_id', 'oc_' + '1234567890abcdef'),
  allow('test/cli-onboarding.test.mjs', 'secret_assignment', 'feishu-secret-variant'),
  allow('test/cli-template.test.mjs', 'secret_assignment', 'list-secret-value'),
  allow('test/cli-template.test.mjs', 'secret_assignment', 'schema-secret-token'),
  allow('test/cli-template.test.mjs', 'secret_assignment', 'dryrun-secret-value'),
  allow('test/cli-template.test.mjs', 'secret_assignment', 'ghost-secret-value'),
  allow('test/config.test.mjs', 'secret_assignment', 'super-secret-value'),
  allow(
    'test/error-redact.test.mjs',
    'bearer_token',
    'Bea' + 'rer abcdefghijklmnopqrstuvwxyz0123456789',
  ),
  allow('test/feishu-domain.test.mjs', 'secret_assignment', 'super-secret-value'),
  allow('test/local-hitl-loop.test.mjs', 'secret_assignment', 'loop-secret-sentinel'),
  allow('test/mcp-inbound-inbox.test.mjs', 'secret_assignment', 'mcp-secret-sentinel-12345'),
  allow('test/mcp-path-containment.test.mjs', 'secret_assignment', 'secret_stdio_sentinel'),
  allow('test/recall-cli.test.mjs', 'secret_assignment', 'test_secret_value_1234567890'),
  allow('test/release-gate-lib.test.mjs', 'secret_assignment', 'parent-secret-value'),
  allow('test/send-ack.test.mjs', 'secret_assignment', 'cli_test_secret_value'),
  allow('test/send-ack.test.mjs', 'secret_assignment', 'mcp_secret_value'),
  allow('test/slice2-round1.test.mjs', 'secret_assignment', 'mcp-secret-r1-value'),
  allow(
    'test/slice2-round1.test.mjs',
    'feishu_webhook_url',
    'https://open.fei' + 'shu.cn/open-apis/bot/v2/ho' + 'ok/mcp-hook-secret-r1',
  ),
  allow(
    'test/slice2-round1.test.mjs',
    'feishu_webhook_url',
    'https://open.fei' + 'shu.cn/open-apis/bot/v2/ho' + 'ok/channel-hook-secret-r1',
  ),
  allow('test/tarball-hygiene-guard.test.mjs', 'secret_assignment', 'supersecretvalue123456'),
]);

const ALLOWLIST_KEYS = new Set(
  CHECK_LEAKS_ALLOWLIST.map((entry) => `${entry.file}\u0000${entry.rule}\u0000${entry.value}`),
);

export function isAllowlistedLeakMatch(file, ruleName, matchText, capturedValue) {
  if (ruleName === 'secret_assignment' && isPlaceholderSecretValue(capturedValue)) {
    return true;
  }
  const normalizedFile = String(file).replace(/\\/g, '/');
  const candidate = ruleName === 'secret_assignment' ? capturedValue : matchText;
  if (typeof candidate !== 'string') return false;
  return ALLOWLIST_KEYS.has(`${normalizedFile}\u0000${ruleName}\u0000${candidate}`);
}
