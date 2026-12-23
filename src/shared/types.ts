/** Shared wire types for artifact references, programs and placement. */

export const SCHEMA_VERSION = 1 as const;
export const PROGRAM_SCHEMA_VERSION = 1 as const;

export type Placement = 'inline' | 'tail' | 'document';
export type DisplayMode = 'inline' | 'fullscreen' | 'pip';
export type InstanceRole = 'primary' | 'secondary';
export type ArtifactKind = 'catalog' | 'widget';
export type ArtifactStatus = 'ready' | 'archived' | 'deleted';
export type BuiltinLayout = 'card' | 'article' | 'free';

export type StyleRef =
  | { kind: 'builtin'; layout: BuiltinLayout }
  | { kind: 'template'; templateId: string; templateVersion: number; snapshot: unknown };

/** One node of the normalized catalog IR. `id` is a Host-generated stable nodeId. */
export interface CatalogNode {
  readonly id: string;
  readonly type: string;
  readonly componentVersion?: string;
  readonly props: Record<string, unknown>;
  readonly children?: readonly string[];
}

export interface ComputedEntry {
  readonly id: string;
  readonly expr: string;
  readonly format?: Record<string, unknown>;
}

export interface WidgetFields {
  readonly title: string;
  readonly initialHeight?: number;
  readonly placeholderMessages?: readonly string[];
  readonly css: string;
  readonly html: string;
  readonly jsFunctions?: string;
  readonly jsExpressions?: readonly string[];
}

export interface CatalogProgram {
  readonly kind: 'catalog';
  readonly root: string;
  readonly nodes: readonly CatalogNode[];
  readonly computed?: readonly ComputedEntry[];
  /** State variables declared with `$name = literal` in the DSL (business state schema). */
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface WidgetProgram {
  readonly kind: 'widget';
  readonly fields: WidgetFields;
  readonly state?: Readonly<Record<string, unknown>>;
}

export type Program = CatalogProgram | WidgetProgram;

export type RevisionOrigin =
  | 'generate' | 'model-edit' | 'user-structure' | 'user-style' | 'restore' | 'fork' | 'import';

export interface StateMigration {
  readonly from: number;
  readonly to: number;
  readonly inherit: boolean;
  readonly rename?: Readonly<Record<string, string>>;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly drop?: readonly string[];
}

export interface Revision {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly artifactId: string;
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly programSchemaVersion: typeof PROGRAM_SCHEMA_VERSION;
  readonly program: Program;
  readonly digest: string;
  readonly origin: RevisionOrigin;
  readonly requestId?: string;
  readonly editedNodeIds?: readonly string[];
  readonly title?: string;
  readonly styleRef: StyleRef;
  readonly stateSchemaVersion: number;
  readonly stateMigration?: StateMigration | null;
  readonly createdAt: number;
}

export interface Artifact {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly ownerSessionId: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly headRevision: number;
  readonly forkedFrom?: { readonly artifactId: string; readonly revision: number };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly status: ArtifactStatus;
}

export interface RenderInstance {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly widgetId: string;
  readonly instanceKey: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly messageId: string | null;
  readonly toolCallId: string | null;
  readonly placement: Placement;
  readonly displayMode: DisplayMode;
  readonly instanceRole: InstanceRole;
  readonly createdAt: number;
}

export interface StateBucket {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly artifactId: string;
  readonly scope: 'artifact' | 'instance';
  readonly scopeId: string;
  readonly stateSchemaVersion: number;
  readonly revisionBase: number;
  readonly stateVersion: number;
  readonly updatedAt: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export type ArtifactRefPolicy = { readonly kind: 'pinned'; readonly revision: number } | { readonly kind: 'head' };

export interface ArtifactReference {
  readonly artifactId: string;
  readonly revisionPolicy: ArtifactRefPolicy;
}
