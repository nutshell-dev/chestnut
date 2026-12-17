/** 固定版本读取结果：sourceVersion 为该技能库当前已发布版本的不透明身份。 */
export interface PublishedSkill { name: string; sourceVersion: string; }

export interface ExportSkillVersionInput { name: string; version: string; destination: string; }

export interface BeginEditInput { skillName: string; }
export interface SkillEditHandle { editId: string; skillName: string; path: string; base: string; }

export type SkillEditStatus = 'editing' | 'saved' | 'published' | 'conflict' | 'busy' | 'unconfirmed';
export type SubmitEditResult =
  | { kind: 'published'; editId: string; version: string }
  | { kind: 'conflict'; editId: string; base: string; current: string; candidate: string }
  | { kind: 'busy'; editId: string; operationId: string };
export interface SkillEditInfo {
  editId: string; skillName: string; status: SkillEditStatus; base: string;
  candidate: string | null; version: string | null; current: string | null;
}
export interface SkillHistoryEntry { version: string; at: string; operationId: string | null; note: string | null; }

export interface SkillVersions {
  createSkill(input: { name: string; sourceDir: string; note: string | null }): Promise<{ version: string }>;
  readPublished(name: string): Promise<PublishedSkill>;
  loadPublished(name: string): Promise<string>;
  formatPublishedForContext(): Promise<string>;
  exportSkillVersion(input: ExportSkillVersionInput): Promise<void>;
  beginEdit(input: BeginEditInput): Promise<SkillEditHandle>;
  /** note 为调用方给的不透明发布说明；本模块不解释、不校验、不据此拒绝。 */
  submitEdit(input: { editId: string; note: string | null }): Promise<SubmitEditResult>;
  editStatus(editId: string): Promise<SkillEditInfo>;
  skillHistory(name: string): Promise<readonly SkillHistoryEntry[]>;
  deleteSkill(name: string): Promise<void>;
}

export type SkillVersionErrorKind = 'invalid_argument' | 'not_found' | 'already_exists' | 'store_error';
export class SkillVersionError extends Error {
  readonly kind: SkillVersionErrorKind;
  readonly evidence: readonly string[];

  constructor(kind: SkillVersionErrorKind, message: string, options?: { cause?: unknown; evidence?: readonly string[] }) {
    super(message, options);
    this.name = 'SkillVersionError';
    this.kind = kind;
    this.evidence = options?.evidence ?? [];
  }
}
