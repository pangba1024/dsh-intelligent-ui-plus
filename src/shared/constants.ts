/** Shared constants for the host and client halves. */
export const PACKAGE_NAME = 'dsh-intelligent-ui-plus';
export const PLUGIN_NAME = 'intelligent-ui-plus';
export const FENCE_KEY = 'iui';

export const TOOL_NAMES = {
  render: 'ui_render',
  widget: 'ui_widget',
  edit: 'ui_edit',
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];
