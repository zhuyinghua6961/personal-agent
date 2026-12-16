import { dateLabel } from '../../api';

export type RequirementStatus = 'candidate' | 'pending' | 'completed';
export type RequirementListStatus = 'pending' | 'completed';

export interface Requirement {
  id: string;
  title: string;
  description: string | null;
  status: RequirementStatus;
  dueDate: string | null;
  completedAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface RequirementImportResult {
  importedCount: number;
}

export const collection = '/v1/admin/requirements';
export const candidatesPath = '/v1/admin/requirements/candidates';
export const importPath = '/v1/admin/requirements/import';
export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 4000;
export const MAX_IMPORT_SELECTION = 100;

export function localTodayDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isOverdueDueDate(dueDate: string | null): boolean {
  return Boolean(dueDate && dueDate < localTodayDate());
}

export function completedAtLabel(value: string | null): string {
  return value ? dateLabel(value) : '未记录';
}
