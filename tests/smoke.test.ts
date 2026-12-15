import { describe, expect, it } from 'vitest';
import * as client from '../src/client/index';
import * as host from '../src/index';
import { FENCE_KEY, PACKAGE_NAME, PLUGIN_NAME, TOOL_NAMES } from '../src/shared/constants';

describe('dsh-intelligent-ui-plus scaffold', () => {
  it('exposes the same plugin name on both halves', () => {
    expect(host.name).toBe(PLUGIN_NAME);
    expect(client.name).toBe(PLUGIN_NAME);
    expect(PACKAGE_NAME).toBe('dsh-intelligent-ui-plus');
  });

  it('uses the self-owned iui fence and tool names', () => {
    expect(FENCE_KEY).toBe('iui');
    expect(TOOL_NAMES).toEqual({
      render: 'ui_render',
      widget: 'ui_widget',
      edit: 'ui_edit',
    });
  });

  it('exports a config schema and callable apply functions', () => {
    expect(host.Config).toBeTypeOf('function');
    expect(host.apply).toBeTypeOf('function');
    expect(client.apply).toBeTypeOf('function');
  });
});
