/**
 * Catalog profiles: which components a turn injects (≤8 signatures per turn).
 *
 * `widget` and the Widget channel in `full` only exist when `enableWidget` is
 * true; the `media` profile was removed from the design.
 */
import type { ComponentSpec, ProfileName } from '../core/registry-types';

export type SelectableProfile = Exclude<ProfileName, 'full'>;

/** Ordered component lists per profile, straight from the design record. */
const PROFILE_MEMBERS: Record<ProfileName, readonly string[]> = {
  explain: ['Stack', 'Card', 'Text', 'Markdown', 'Code', 'Tabs', 'Accordion', 'Timeline'],
  data: ['Stack', 'Grid', 'Card', 'Text', 'Table', 'Chart', 'Button'],
  form: ['Stack', 'Card', 'Text', 'Form', 'Button', 'Choice'],
  code: ['Stack', 'Card', 'Text', 'Markdown', 'Code', 'Accordion'],
  widget: ['Stack', 'Card', 'Text'],
  full: [
    'Stack', 'Grid', 'Card', 'Text', 'Markdown', 'Code', 'Table', 'Chart',
    'Form', 'Button', 'Choice', 'Timeline', 'Tabs', 'Accordion',
  ],
};

export const MAX_INJECTED_COMPONENTS = 8;

export interface ProfileContext {
  readonly enableWidget: boolean;
}

/** Profiles that may be exposed to the model for the current config. */
export function selectableProfiles(ctx: ProfileContext): SelectableProfile[] {
  const base: SelectableProfile[] = ['explain', 'data', 'form', 'code'];
  if (ctx.enableWidget) base.push('widget');
  return base;
}

export function isProfileName(value: unknown): value is ProfileName {
  return value === 'explain' || value === 'data' || value === 'form' || value === 'code'
    || value === 'widget' || value === 'full';
}

/** Component names for a profile; `widget` is unavailable while widgets are disabled. */
export function profileComponents(profile: ProfileName, ctx: ProfileContext): string[] {
  if (profile === 'widget' && !ctx.enableWidget) {
    throw new Error('widget profile is unavailable while enableWidget is false');
  }
  return [...PROFILE_MEMBERS[profile]];
}

/**
 * Deterministic profile selection from free text and an optional model hint.
 * Explicit hints win; otherwise keyword/structure signals decide; default is
 * `explain` (smallest useful set). `full` is only reachable via hint.
 */
export interface ProfileSelection {
  readonly profile: ProfileName;
  readonly reason: 'hint' | 'keyword' | 'score' | 'default';
  readonly score: number;
}

const SIGNALS: Record<Exclude<ProfileName, 'full'>, readonly RegExp[]> = {
  data: [
    /\b(dashboard|chart|graphs?|plot|bar chart|line chart|pie chart|table|dataset|analytics|kpi|metric|forecast|statistics|stats|revenue|sales|trend)\b/i,
    /(图表|看板|仪表盘|表格|数据|柱状图|折线图|饼图|趋势|统计|报表|排行)/,
  ],
  form: [
    /\b(form|questionnaire|survey|quiz|calculator|input fields?|checklist|booking|sign[- ]?up|apply)\b/i,
    /(表单|问卷|测验|计算器|输入框|预订|填写|勾选清单|调查)/,
  ],
  code: [
    /\b(code review|diff|patch|pull request|code snippet|implementation|function|class|regex|sql|api)\b/i,
    /(代码审查|代码审查|diff|重构|补丁|函数|算法|实现|脚本|接口定义)/,
  ],
  widget: [
    /\b(3d|three\.js|threejs|webgl|shader|canvas|simulation|game|physics|interactive scene)\b/i,
    /(三维|3D|仿真|游戏|动画|物理模拟|交互场景)/,
  ],
  explain: [
    /\b(explain|how (it|does) .*work|mechanism|process|flow|diagram|architecture|lifecycle|compare|comparison|timeline|steps)\b/i,
    /(解释|原理|机制|流程|图示|架构|生命周期|对比|时间线|步骤|推导)/,
  ],
};

export function selectProfile(text: string, hint: unknown, ctx: ProfileContext): ProfileSelection {
  if (hint === 'full') return { profile: 'full', reason: 'hint', score: 0 };
  if (hint === 'widget' && ctx.enableWidget) return { profile: 'widget', reason: 'hint', score: 0 };
  if (hint === 'explain' || hint === 'data' || hint === 'form' || hint === 'code') {
    return { profile: hint, reason: 'hint', score: 0 };
  }
  const available = selectableProfiles(ctx);
  let best: SelectableProfile = 'explain';
  let bestScore = 0;
  for (const profile of available) {
    let score = 0;
    for (const signal of SIGNALS[profile] ?? []) {
      const matches = text.match(new RegExp(signal.source, signal.flags.includes('g') ? signal.flags : `${signal.flags}g`));
      score += matches?.length ?? 0;
    }
    if (score > bestScore) {
      best = profile;
      bestScore = score;
    }
  }
  if (bestScore === 0) return { profile: 'explain', reason: 'default', score: 0 };
  return { profile: best, reason: 'keyword', score: bestScore };
}

/**
 * When validation hits a component outside the profile, suggest the profile
 * that contains all of the missing components (or `full`).
 */
export function suggestProfile(missing: readonly string[], ctx: ProfileContext): ProfileName {
  const candidates: ProfileName[] = [...selectableProfiles(ctx), 'full'];
  for (const profile of candidates) {
    const members = new Set(PROFILE_MEMBERS[profile]);
    if (missing.every(name => members.has(name))) return profile;
  }
  return 'full';
}

export function componentsForProfile(
  components: readonly ComponentSpec[],
  profile: ProfileName,
  ctx: ProfileContext,
): ComponentSpec[] {
  const names = new Set(profileComponents(profile, ctx));
  return components.filter(component => names.has(component.name));
}

export { PROFILE_MEMBERS };
