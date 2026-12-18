import { ApiError } from './conversations';

export type ReaderFile = { id: string; name: string; size?: number; format?: string; conversationId?: string };
export type OpenFileReader = (file: ReaderFile, trigger: HTMLButtonElement) => void;

export function readerFormat({ name, format }: ReaderFile) {
  const extension = format ?? name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (extension === 'pdf' || extension === 'docx' || extension === 'xlsx') return extension;
  if (extension === 'doc' || extension === 'xls') return 'unsupported';
}

export function readerError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 413) return '文件超出预览大小限制。可以下载原件查看。';
    if (error.status === 415) return '此文件暂不支持预览。可以下载原件查看。';
    if (error.status === 404) return '文件不存在或无法访问。';
    if (error.status === 503) return '预览服务暂时不可用，请稍后重试。';
    if (error.status === 504) return '预览加载超时，请重试。';
  }
  return '无法加载预览。请重试，或下载原件。';
}
