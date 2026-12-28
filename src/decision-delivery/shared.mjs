/**
 * Shared constants, secret-scrubbing helpers, and card-patching transport
 * primitives for `src/decision-delivery/*`.
 */

import { defaultHitlStorePath } from '../config.mjs';
import { scrubConfiguredSecrets as scrubSecrets } from '../secret-scrub.mjs';
import { redactSensitiveText } from '../security/redact.mjs';

export const DEFAULT_STORE_PATH = defaultHitlStorePath();
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

const SERVICE_SECRET_ENV_KEYS = [
  'LARK_APP_SECRET',
  'FEISHU_APP_SECRET',
  'LARK_APP_ID',
  'FEISHU_APP_ID',
  'AGENT_WEBHOOK_URL',
];

export async function patchDecisionCard(client, messageId, card) {
  if (!client || !messageId || typeof client.im?.message?.patch !== 'function') {
    return { ok: false, error: 'Feishu message.patch is unavailable.' };
  }
  try {
    const response = await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: `Feishu API rejected the card patch: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export async function patchDecisionCardViaChannel(channel, messageId, card) {
  if (!channel || !messageId || typeof channel.patchCard !== 'function') {
    return { ok: false, error: 'Channel patchCard is unavailable.' };
  }
  try {
    const response = await channel.patchCard({ messageId, card });
    if (response && typeof response === 'object' && response.ok === false) {
      return {
        ok: false,
        error:
          typeof response.error === 'string' && response.error !== ''
            ? response.error
            : 'Channel rejected the card patch.',
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export function collectServiceSecrets(env, config, extra = []) {
  const values = [];
  if (config && typeof config === 'object') {
    values.push(config.appSecret, config.appId, config.webhookUrl);
  }
  if (env && typeof env === 'object') {
    for (const key of SERVICE_SECRET_ENV_KEYS) {
      values.push(env[key]);
    }
  }
  if (Array.isArray(extra)) values.push(...extra);
  else if (extra) values.push(extra);
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
}

export function normalizeServicePatchError(value, secrets = []) {
  let text = String(value ?? 'card patch failed');
  text = text.split(/\r\n|[\r\n\u2028\u2029]/)[0];
  text = scrubSecrets(text, secrets);
  text = redactSensitiveText(text);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (text.length > 500) text = text.slice(0, 500);
  return text === '' ? 'card patch failed' : text;
}
