/** Ref marker shared by the compiler, validator and view-model (pure, no Node imports). */
export const REF_PREFIX = '@ref:';
export const isRefMarker = (value: string): boolean => value.startsWith(REF_PREFIX);
