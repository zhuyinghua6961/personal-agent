import { File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileType, FileVideo, Presentation } from 'lucide-react';
import './file-type-icon.css';

const fileTypes = {
  pdf: { label: 'PDF', icon: FileType, tone: 'pdf' },
  docx: { label: 'Word', icon: FileText, tone: 'document' },
  xlsx: { label: 'Excel', icon: FileSpreadsheet, tone: 'spreadsheet' },
  csv: { label: 'CSV', icon: FileSpreadsheet, tone: 'spreadsheet' },
  pptx: { label: 'PowerPoint', icon: Presentation, tone: 'presentation' },
  markdown: { label: 'Markdown', icon: FileText, tone: 'document' },
  txt: { label: '文本', icon: FileText, tone: 'neutral' },
  image: { label: '图片', icon: FileImage, tone: 'document' },
  audio: { label: '音频', icon: FileAudio, tone: 'neutral' },
  video: { label: '视频', icon: FileVideo, tone: 'neutral' },
  archive: { label: '压缩包', icon: FileArchive, tone: 'neutral' },
  file: { label: '文件', icon: File, tone: 'neutral' },
};

const extensions = new Map<string, keyof typeof fileTypes>([
  ['pdf', 'pdf'], ['doc', 'docx'], ['docx', 'docx'], ['xls', 'xlsx'], ['xlsx', 'xlsx'], ['csv', 'csv'],
  ['ppt', 'pptx'], ['pptx', 'pptx'], ['md', 'markdown'], ['markdown', 'markdown'], ['txt', 'txt'],
  ['png', 'image'], ['jpeg', 'image'], ['jpg', 'image'], ['gif', 'image'], ['webp', 'image'], ['svg', 'image'],
  ['mp3', 'audio'], ['wav', 'audio'], ['mp4', 'video'], ['webm', 'video'],
  ['zip', 'archive'], ['gz', 'archive'], ['7z', 'archive'],
]);

export function filePresentation(name: string, format?: string) {
  const extension = name.includes('.') ? name.split('.').at(-1)?.toLowerCase() ?? '' : '';
  return fileTypes[extensions.get(format ?? '') ?? extensions.get(extension) ?? 'file'];
}

export function FileTypeIcon({ type }: { type: ReturnType<typeof filePresentation> }) {
  const Icon = type.icon;
  return <span className="file-type-icon" data-tone={type.tone} aria-hidden="true"><Icon size={18} /></span>;
}

export function fileSizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + '\u00a0B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(0) + '\u00a0KB';
  return (bytes / 1024 ** 2).toFixed(1) + '\u00a0MB';
}
