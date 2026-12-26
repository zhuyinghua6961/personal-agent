import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { extractLocalDocumentText, isSupportedDocumentPath } from '../src/local-documents';
import { prepareFile } from '../src/local-files';
import { workspaceIdentity } from '../src/local-permissions';

function buildZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, '\\$1');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += obj + '\n';
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

test('extractLocalDocumentText reads DOCX, PPTX, XLSX, and PDF documents cleanly', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-docs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(isSupportedDocumentPath('resume.pdf'), true);
  assert.equal(isSupportedDocumentPath('notes.docx'), true);
  assert.equal(isSupportedDocumentPath('notes.txt'), false);

  const docx = buildZip({
    'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>张三 &amp; 简历</w:t></w:r></w:p><w:p><w:r><w:t>后端工程师</w:t></w:r></w:p></w:body></w:document>',
  });
  const docxPath = join(root, 'resume.docx');
  writeFileSync(docxPath, docx);
  const docxText = await extractLocalDocumentText(docxPath, docx, 1024 * 1024);
  assert.equal(docxText.truncated, false);
  assert.match(docxText.text, /张三 & 简历/);
  assert.match(docxText.text, /后端工程师/);

  const pptx = buildZip({
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Architecture Overview</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Next Steps</a:t></a:r></a:p></p:sld>',
  });
  const pptxText = await extractLocalDocumentText(join(root, 'deck.pptx'), pptx, 1024 * 1024);
  assert.match(pptxText.text, /\[第 1 页\]\nArchitecture Overview/);
  assert.match(pptxText.text, /\[第 2 页\]\nNext Steps/);

  const xlsx = buildZip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="候选人"/></sheets></workbook>',
    'xl/sharedStrings.xml': '<sst><si><t>姓名</t></si><si><t>李四</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>年限</t></is></c></row><row><c t="s"><v>1</v></c><c><v>6</v></c></row></sheetData></worksheet>',
  });
  const xlsxText = await extractLocalDocumentText(join(root, 'list.xlsx'), xlsx, 1024 * 1024);
  assert.match(xlsxText.text, /\[工作表: 候选人\]/);
  assert.match(xlsxText.text, /姓名\t年限/);
  assert.match(xlsxText.text, /李四\t6/);

  const pdfPath = join(root, 'resume.pdf');
  const pdf = buildMinimalPdf('Hello Resume 2026');
  writeFileSync(pdfPath, pdf);
  const workspace = { path: root, identity: workspaceIdentity(root) };
  const plan = await prepareFile(workspace, { kind: 'read', path: 'resume.pdf' }, new AbortController().signal);
  const outcome = await plan.execute(new AbortController().signal, () => {});
  assert.equal(outcome.results?.[0]?.effect, 'read');
  assert.ok(outcome.output && 'text' in outcome.output);
  assert.match(outcome.output.text, /Hello Resume 2026/);
});
