/**
 * MCP handlers for template discovery and schema inspection:
 *   - list_decision_templates
 *   - get_decision_template_schema
 *   - get_ui_blocks_schema
 */

import { BLOCKS_SCHEMA } from '../../blocks.mjs';
import { sanitizeTemplateDiagnostic } from '../../templates/sanitize.mjs';

export function createTemplateHandlers(ctx) {
  const {
    currentCatalog,
    sanitizer: { activeSecrets, safeTemplateName, sanitizeTemplateOutward },
  } = ctx;

  const listTemplatesPayload = () => {
    const secrets = activeSecrets();
    const catalog = currentCatalog();
    const payload = {
      ok: true,
      templates: catalog.listTemplateDescriptors({ secrets }),
    };
    return sanitizeTemplateOutward(payload, secrets);
  };

  const getTemplateSchema = (args) => {
    const name = args.template;
    const secrets = activeSecrets();
    const catalog = currentCatalog();
    const template = catalog.getTemplate(name);
    if (!template) {
      return sanitizeTemplateOutward(
        {
          ok: false,
          code: 'UNKNOWN_TEMPLATE',
          template: safeTemplateName(name, secrets),
          available_templates: catalog.listTemplates(),
        },
        secrets,
      );
    }
    if (typeof template.getSchema !== 'function') {
      return {
        ok: false,
        code: 'TEMPLATE_SCHEMA_UNAVAILABLE',
        template: safeTemplateName(name, secrets),
      };
    }
    try {
      const schema = template.getSchema({ secrets });
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return {
          ok: false,
          code: 'TEMPLATE_SCHEMA_UNAVAILABLE',
          template: safeTemplateName(name, secrets),
        };
      }
      return sanitizeTemplateOutward({ ok: true, ...schema }, secrets);
    } catch (error) {
      return sanitizeTemplateOutward(
        {
          ok: false,
          code: 'TEMPLATE_SCHEMA_ERROR',
          template: safeTemplateName(name, secrets),
          message: sanitizeTemplateDiagnostic(
            error?.message ?? 'template schema generation failed',
            secrets,
          ),
        },
        secrets,
      );
    }
  };

  const getBlocksSchema = () => {
    const secrets = activeSecrets();
    return sanitizeTemplateOutward(
      {
        ok: true,
        blocks_schema: BLOCKS_SCHEMA,
      },
      secrets,
    );
  };

  return {
    list_decision_templates: async () => listTemplatesPayload(),
    get_decision_template_schema: async (args) => getTemplateSchema(args),
    get_ui_blocks_schema: async () => getBlocksSchema(),
  };
}
