import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { LocalExecutionError } from './local-execution';

const execFileAsync = promisify(execFile);

const MAX_ZIP_ENTRIES = 512;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED = 12 * 1024 * 1024;
const PDF_TIMEOUT_MS = 15_000;
const PDF_MAX_BUFFER = 2 * 1024 * 1024;

const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.xlsx']);

export function isSupportedDocumentPath(filePath: string): boolean {
  return DOCUMENT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function fail(code: string, message: string): never {
  throw new LocalExecutionError(code, message);
}

function clipText(raw: string, maxBytes: number): { text: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const bytes = Buffer.from(normalized, 'utf8');
  if (bytes.length <= maxBytes) return { text: normalized, truncated: false };
  return {
    text: new TextDecoder('utf-8').decode(bytes.subarray(0, maxBytes), { stream: true }),
    truncated: true,
  };
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
        return String.fromCodePoint(code);
      }
    }
  });
}

function readZipEntries(archive: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail.
  const minOffset = Math.max(0, archive.length - 65_557);
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= minOffset; offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) fail('INVALID_DOCUMENT', '文档格式无效或已损坏。');
  const entryCount = archive.readUInt16LE(eocd + 10);
  const centralSize = archive.readUInt32LE(eocd + 12);
  const centralOffset = archive.readUInt32LE(eocd + 16);
  if (entryCount > MAX_ZIP_ENTRIES || centralOffset + centralSize > archive.length) {
    fail('INVALID_DOCUMENT', '文档结构超出安全解析限制。');
  }

  const entries = new Map<string, Buffer>();
  let totalUncompressed = 0;
  let cursor = centralOffset;
  for (let i = 0; i < entryCount && cursor + 46 <= centralOffset + centralSize; i++) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) fail('INVALID_DOCUMENT', '文档索引损坏。');
    const method = archive.readUInt16LE(cursor + 10);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLen = archive.readUInt16LE(cursor + 28);
    const extraLen = archive.readUInt16LE(cursor + 30);
    const commentLen = archive.readUInt16LE(cursor + 32);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.xml')) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES || totalUncompressed + uncompressedSize > MAX_TOTAL_UNCOMPRESSED) {
      continue;
    }
    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.length) continue;
    const payload = archive.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = payload;
    } else if (method === 8) {
      try {
        content = inflateRawSync(payload, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch {
        continue;
      }
    } else {
      continue;
    }
    totalUncompressed += content.length;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) break;
    entries.set(name, content);
  }
  return entries;
}

function extractDocxXml(xml: string): string {
  const withBreaks = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:(?:p|tr)>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(withBreaks)
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
}

function extractDocx(bytes: Buffer): string {
  const entries = readZipEntries(bytes);
  const parts: string[] = [];
  const doc = entries.get('word/document.xml');
  if (!doc) fail('INVALID_DOCUMENT', 'DOCX 文档缺少正文内容。');
  const ordered = [
    ...[...entries.keys()].filter((name) => /^word\/header\d+\.xml$/i.test(name)).sort(),
    'word/document.xml',
    ...[...entries.keys()].filter((name) => /^word\/footer\d+\.xml$/i.test(name)).sort(),
  ];
  for (const name of ordered) {
    const buf = entries.get(name);
    if (!buf) continue;
    const text = extractDocxXml(buf.toString('utf8')).trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

function extractPptx(bytes: Buffer): string {
  const entries = readZipEntries(bytes);
  const slides = [...entries.keys()]
    .map((name) => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => Boolean(item.match))
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  if (!slides.length) fail('INVALID_DOCUMENT', 'PPTX 文档未包含可读取的幻灯片。');
  const sections: string[] = [];
  for (const { name, match } of slides) {
    const xml = entries.get(name)!.toString('utf8');
    const text = decodeXmlEntities(
      xml
        .replace(/<a:br\b[^>]*\/>/g, '\n')
        .replace(/<\/a:p>/g, '\n')
        .replace(/<[^>]+>/g, ''),
    ).trim();
    if (text) sections.push(`[第 ${match[1]} 页]\n${text}`);
  }
  return sections.join('\n\n');
}

function extractXlsx(bytes: Buffer): string {
  const entries = readZipEntries(bytes);
  const sharedStrings: string[] = [];
  const sharedXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  if (sharedXml) {
    for (const match of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const text = decodeXmlEntities(match[1].replace(/<[^>]+>/g, ''));
      sharedStrings.push(text);
    }
  }
  const sheetNames: string[] = [];
  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8');
  if (workbookXml) {
    for (const match of workbookXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(match[1]));
    }
  }
  const sheets = [...entries.keys()]
    .map((name) => ({ name, match: /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => Boolean(item.match))
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  if (!sheets.length) fail('INVALID_DOCUMENT', 'XLSX 文档未包含工作表。');

  const sections: string[] = [];
  for (let i = 0; i < sheets.length; i++) {
    const { name, match } = sheets[i];
    const xml = entries.get(name)!.toString('utf8');
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1];
        const body = cellMatch[2];
        const typeMatch = /\bt="([^"]+)"/.exec(attrs);
        const type = typeMatch?.[1] ?? '';
        let value = '';
        if (type === 'inlineStr') {
          value = decodeXmlEntities(body.replace(/<[^>]+>/g, ''));
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
          if (vMatch) {
            const raw = decodeXmlEntities(vMatch[1]);
            value = type === 's' ? (sharedStrings[Number(raw)] ?? '') : raw;
          }
        }
        cells.push(value.replace(/\s+/g, ' ').trim());
      }
      if (cells.some(Boolean)) rows.push(cells.join('\t'));
    }
    const label = sheetNames[i] ?? `Sheet ${match[1]}`;
    if (rows.length) sections.push(`[工作表: ${label}]\n${rows.join('\n')}`);
  }
  return sections.join('\n\n');
}

const MAC_PDFKIT_SCRIPT = [
  'ObjC.import("Foundation");',
  'ObjC.import("PDFKit");',
  'function run(argv) {',
  '  var url = $.NSURL.fileURLWithPath(argv[0]);',
  '  var doc = $.PDFDocument.alloc.initWithURL(url);',
  '  if (!doc || doc.isNil()) throw new Error("PDF_UNREADABLE");',
  '  if (doc.isLocked) throw new Error("PDF_ENCRYPTED");',
  '  var count = doc.pageCount;',
  '  var pages = [];',
  '  for (var i = 0; i < count; i++) {',
  '    var page = doc.pageAtIndex(i);',
  '    var str = page ? ObjC.unwrap(page.string) : "";',
  '    if (str && str.trim()) pages.push("[第 " + (i + 1) + " 页]\\n" + str.trim());',
  '  }',
  '  return pages.join("\\n\\n");',
  '}',
].join('\n');

async function findExecutable(candidates: string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

async function extractPdf(filePath: string, signal?: AbortSignal): Promise<string> {
  const pdftotext = await findExecutable(['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext']);
  if (pdftotext) {
    try {
      const { stdout } = await execFileAsync(pdftotext, ['-enc', 'UTF-8', '-eol', 'unix', filePath, '-'], {
        maxBuffer: PDF_MAX_BUFFER,
        timeout: PDF_TIMEOUT_MS,
        signal,
      });
      return stdout;
    } catch (error) {
      signal?.throwIfAborted();
      const stderr = String((error as { stderr?: string })?.stderr ?? '');
      if (/incorrect password|encrypted/i.test(stderr)) {
        fail('PDF_ENCRYPTED', '此 PDF 已加密，无法直接提取文字。');
      }
      // Fall through to macOS PDFKit if available.
    }
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_PDFKIT_SCRIPT, filePath], {
        maxBuffer: PDF_MAX_BUFFER,
        timeout: PDF_TIMEOUT_MS,
        signal,
      });
      return stdout;
    } catch (error) {
      signal?.throwIfAborted();
      const detail = String((error as { stderr?: string; message?: string })?.stderr ?? (error as Error)?.message ?? '');
      if (detail.includes('PDF_ENCRYPTED')) fail('PDF_ENCRYPTED', '此 PDF 已加密，无法直接提取文字。');
      fail('PDF_UNREADABLE', '无法从该 PDF 提取文本，请确认文件未损坏。');
    }
  }
  fail('PDF_UNSUPPORTED', '当前系统未安装 pdftotext，无法直接提取 PDF 文本。');
}

export async function extractLocalDocumentText(
  filePath: string,
  bytes: Buffer,
  maxTextBytes: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  const ext = path.extname(filePath).toLowerCase();
  let raw = '';
  if (ext === '.pdf') raw = await extractPdf(filePath, signal);
  else if (ext === '.docx') raw = extractDocx(bytes);
  else if (ext === '.pptx') raw = extractPptx(bytes);
  else if (ext === '.xlsx') raw = extractXlsx(bytes);
  else fail('BINARY_FILE', '不支持读取此文件格式。');

  const clipped = clipText(raw, maxTextBytes);
  if (!clipped.text) {
    return {
      text: ext === '.pdf'
        ? '此 PDF 未包含可提取的文本层（可能是纯图片扫描件）。'
        : '该文档中未提取到可见文本内容。',
      truncated: false,
    };
  }
  return clipped;
}
