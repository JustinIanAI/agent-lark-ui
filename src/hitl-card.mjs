/**
 * Universal Feishu/Lark Card 2.0 renderer for `agent_hitl_v1` DecisionRequests.
 *
 * Three views share one layout:
 *   - renderDecisionCard        live card with interactive controls
 *   - renderResolvedDecisionCard locked card with the operator's choice
 *   - renderExpiredDecisionCard  locked card for expired/unknown decisions
 *
 * Locked views never contain buttons, forms, inputs or selectors.
 */

import { HITL_PROTOCOL, normalizeDecisionRequest } from './hitl-protocol.mjs';

const HEADER_TEMPLATES = Object.freeze({
  red: 'red',
  orange: 'orange',
  blue: 'blue',
  green: 'green',
  grey: 'grey',
});

/**
 * Dual-threshold adaptive button layout.
 *
 * Feishu Desktop squeezes 3-4 long buttons placed side-by-side inside a
 * single `column_set` and clips their labels. Buttons therefore stay in one
 * horizontal `column_set` only for <= 2 options whose labels are short
 * (<= 20 visual width units, i.e. 10 CJK characters or 20 ASCII characters);
 * otherwise each option renders as a direct full-width (`width: "fill"`)
 * button, one per row, on both Feishu Desktop and Mobile.
 */
export const HORIZONTAL_BUTTON_MAX_COUNT = 2;
export const HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH = 20;

/**
 * Count visual width units: ASCII printable code points (<= 0x7F) are 1 unit,
 * CJK / fullwidth / non-ASCII / emoji code points are 2 units.
 *
 * @param {unknown} text
 * @returns {number}
 */
export function measureVisualWidth(text) {
  let width = 0;
  for (const char of Array.from(String(text ?? ''))) {
    width += (char.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2;
  }
  return width;
}

/**
 * @param {Array<{label?: string}>} options
 * @returns {boolean}
 */
export function shouldStackButtonsVertically(options) {
  const list = Array.isArray(options) ? options : [];
  if (list.length > HORIZONTAL_BUTTON_MAX_COUNT) return true;
  return list.some(
    (option) =>
      measureVisualWidth(option?.label) > HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  );
}

/**
 * Header colour precedence:
 *   critical urgency or action_trigger -> red
 *   warning urgency or approval       -> orange
 *   single_choice / default           -> blue
 */
export function headerTemplateFor(request) {
  const kind = request?.kind;
  const urgency = request?.urgency;
  if (kind === 'action_trigger' || urgency === 'critical') {
    return HEADER_TEMPLATES.red;
  }
  if (kind === 'approval' || urgency === 'warning') {
    return HEADER_TEMPLATES.orange;
  }
  return HEADER_TEMPLATES.blue;
}

export function formatClock(timestamp) {
  const date = timestamp ? new Date(timestamp) : new Date();
  if (!Number.isFinite(date.getTime())) return '--:--';
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function shortRequestId(requestId) {
  if (typeof requestId !== 'string') return '';
  return requestId.length <= 32 ? requestId : `${requestId.slice(0, 31)}…`;
}

function metadataMarkdown(request) {
  const parts = [];
  if (request.goal_id) parts.push(`**Goal** \`${request.goal_id}\``);
  if (request.item_id !== null && request.item_id !== undefined) {
    parts.push(`**Item #${request.item_id}**`);
  }
  parts.push(`🔖 \`${shortRequestId(request.request_id)}\``);
  if (request.urgency && request.urgency !== 'normal') {
    parts.push(
      request.urgency === 'critical' ? '🚨 **紧急**' : '⚠️ **需关注**',
    );
  }
  return parts.join(' · ');
}

function detailPanel(request) {
  if (typeof request.detail_markdown !== 'string') return null;
  if (request.detail_markdown.trim() === '') return null;
  return {
    tag: 'collapsible_panel',
    element_id: 'detail_panel',
    expanded: false,
    header: {
      title: { tag: 'markdown', content: '**查看完整方案 / Diff 详情**' },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        size: '16px 16px',
      },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    elements: [{ tag: 'markdown', content: request.detail_markdown }],
  };
}

function mapButtonType(style) {
  if (style === 'primary') return 'primary';
  if (style === 'danger') return 'danger';
  return 'default';
}

function buttonName(prefix, optionId) {
  const safe = String(optionId).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 18);
  return `${prefix}_${safe}`.slice(0, 40);
}

function optionButton(request, option, { inForm, width = 'default' }) {
  const value = {
    protocol: HITL_PROTOCOL,
    request_id: request.request_id,
    choice_id: option.id,
    source_bot: request.source_bot,
  };
  if (request.item_id !== null && request.item_id !== undefined) {
    value.item_id = request.item_id;
  }
  if (request.goal_id) value.goal_id = request.goal_id;
  const button = {
    tag: 'button',
    text: { tag: 'plain_text', content: option.label },
    type: mapButtonType(option.style),
    width,
    value,
  };
  if (inForm) {
    button.name = buttonName('choice', option.id);
    button.form_action_type = 'submit';
  } else {
    button.behaviors = [{ type: 'callback', value }];
  }
  return button;
}

function buttonRow(buttons) {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_align: 'left',
    horizontal_spacing: '8px',
    columns: buttons.map((button) => ({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [button],
    })),
  };
}

/**
 * Build the button elements for a set of options.
 *
 * @param {Array<object>} options
 * @param {{request: object, inForm: boolean}} context
 * @returns {object[]} Card 2.0 elements
 */
function buildButtonElements(options, { request, inForm }) {
  const stacked = shouldStackButtonsVertically(options);
  const buttons = options.map((option) =>
    optionButton(request, option, {
      inForm,
      width: stacked ? 'fill' : 'default',
    }),
  );
  return stacked ? buttons : [buttonRow(buttons)];
}

function controlsFor(request) {
  const elements = [];

  if (request.kind === 'single_choice' && request.options.length > 4) {
    const select = {
      tag: 'select_static',
      name: 'selected_choice',
      placeholder: { tag: 'plain_text', content: '请选择一个方案' },
      options: request.options.map((option) => ({
        text: { tag: 'plain_text', content: option.label },
        value: option.id,
      })),
      width: 'fill',
    };
    const submit = {
      tag: 'button',
      name: 'submit_choice',
      form_action_type: 'submit',
      text: { tag: 'plain_text', content: '确认选择' },
      type: 'primary',
      width: 'fill',
      value: {
        protocol: HITL_PROTOCOL,
        request_id: request.request_id,
        source_bot: request.source_bot,
        kind: 'single_choice',
        select_field: 'selected_choice',
      },
    };
    elements.push({
      tag: 'form',
      name: 'choice_form',
      elements: [select, submit],
    });
    return elements;
  }

  if (request.kind === 'approval' && request.allow_input !== false) {
    elements.push({
      tag: 'markdown',
      content: '> 一键批准/拒绝；也可填写备注后点击按钮提交。',
    });
    elements.push({
      tag: 'form',
      name: 'approval_form',
      elements: [
        {
          tag: 'input',
          name: 'remark',
          placeholder: {
            tag: 'plain_text',
            content: '可选：填写修改意见 / 备注',
          },
          max_length: 500,
          width: 'fill',
        },
        ...buildButtonElements(request.options, { request, inForm: true }),
      ],
    });
    return elements;
  }

  elements.push(
    ...buildButtonElements(request.options, { request, inForm: false }),
  );
  return elements;
}

function baseCard({ request, titlePrefix, template, extraElements, notice }) {
  const elements = [
    { tag: 'markdown', content: metadataMarkdown(request) },
    { tag: 'markdown', content: request.summary },
  ];
  if (typeof notice === 'string' && notice.trim() !== '') {
    elements.push({ tag: 'markdown', content: notice.trim() });
  }
  const panel = detailPanel(request);
  if (panel) elements.push(panel);
  if (Array.isArray(extraElements)) elements.push(...extraElements);

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: {
        tag: 'plain_text',
        content: `${titlePrefix}${request.title}`,
      },
      template,
    },
    body: { elements },
  };
}

/**
 * Live decision card.
 *
 * @param {object} request DecisionRequest (normalized or raw)
 * @param {{notice?: string}} [options] optional banner (e.g. retry hint)
 */
export function renderDecisionCard(request, { notice } = {}) {
  const normalized = normalizeDecisionRequest(request);
  const card = baseCard({
    request: normalized,
    titlePrefix: `[待决策 · ${normalized.source_bot}] `,
    template: headerTemplateFor(normalized),
    notice,
    extraElements: controlsFor(normalized),
  });
  return card;
}

/**
 * Locked in-flight card returned by the fast ACK while the outbound webhook is
 * being delivered in the background. Never contains interactive controls.
 *
 * @param {object} request
 * @param {{choice_label?: string, at?: string, targetLabel?: string, target_label?: string}} [info]
 */
export function renderProcessingDecisionCard(request, info = {}) {
  const normalized = normalizeDecisionRequest(request);
  const label =
    typeof info.choice_label === 'string' && info.choice_label.trim() !== ''
      ? info.choice_label.trim()
      : '所选项';
  const target =
    (typeof info.targetLabel === 'string' && info.targetLabel.trim()) ||
    (typeof info.target_label === 'string' && info.target_label.trim()) ||
    'Agent';
  const clock = formatClock(info.at);
  const lines = [
    `**⏳ 已提交：${label}**`,
    '',
    `${clock} · 正在通知 ${target}…`,
  ];
  return baseCard({
    request: normalized,
    titlePrefix: `[处理中 · ${normalized.source_bot}] `,
    template: HEADER_TEMPLATES.blue,
    extraElements: [{ tag: 'markdown', content: lines.join('\n') }],
  });
}

function resolutionOption(request, resolution) {
  const choiceId = resolution?.choice_id;
  return request.options.find((option) => option.id === choiceId) ?? null;
}

function isNegativeChoice(request, resolution) {
  const option = resolutionOption(request, resolution);
  if (resolution?.choice_id === 'reject') return true;
  return option?.style === 'danger';
}

/**
 * Locked card shown after a decision is recorded.
 *
 * @param {object} request
 * @param {{choice_id: string, choice_label?: string, input_text?: string|null, operator_id?: string, resolved_at?: string, event_id?: string}} resolution
 */
export function renderResolvedDecisionCard(request, resolution) {
  const normalized = normalizeDecisionRequest(request);
  const option = resolutionOption(normalized, resolution);
  const label =
    resolution?.choice_label ?? option?.label ?? resolution?.choice_id ?? '已处理';
  const negative = isNegativeChoice(normalized, resolution);
  const icon = negative ? '❌' : '✅';
  const clock = formatClock(resolution?.resolved_at);
  const lines = [
    `**${icon} 已选择：${label}**`,
    '',
    `${clock} · 由你确认`,
  ];
  const remark =
    typeof resolution?.input_text === 'string' ? resolution.input_text.trim() : '';
  if (remark !== '') lines.push('', `💬 备注：${remark}`);

  return baseCard({
    request: normalized,
    titlePrefix: `[已决策 · ${normalized.source_bot}] `,
    template: negative ? HEADER_TEMPLATES.grey : HEADER_TEMPLATES.green,
    extraElements: [{ tag: 'markdown', content: lines.join('\n') }],
  });
}

/**
 * Locked card for expired / already-invalid decisions.
 *
 * @param {object} request
 * @param {{reason?: string, at?: string}} [info]
 */
export function renderExpiredDecisionCard(request, info = {}) {
  const normalized = normalizeDecisionRequest(request);
  const reason =
    typeof info.reason === 'string' && info.reason.trim() !== ''
      ? info.reason.trim()
      : '该决策已超过有效期或已被处理。';
  const at = info.at ?? new Date().toISOString();
  const stamp = Number.isFinite(Date.parse(at))
    ? `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : String(at);
  const lines = [
    '**⚠️ 该决策已处理或已失效**',
    '',
    `${reason} · ${stamp}`,
  ];
  return baseCard({
    request: normalized,
    titlePrefix: `[已失效 · ${normalized.source_bot}] `,
    template: HEADER_TEMPLATES.grey,
    extraElements: [{ tag: 'markdown', content: lines.join('\n') }],
  });
}
