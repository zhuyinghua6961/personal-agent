import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, X } from 'lucide-react';
import { FileTypeIcon, filePresentation, fileSizeLabel } from './FileTypeIcon';
import { readerFormat, type ReaderFile } from './fileReaderTypes';
import type { Api, Request } from './conversations';
import './file-reader.css';

const PDFFileReader = lazy(() => import('./PDFFileReader'));
const WorkbookReader = lazy(() => import('./WorkbookReader'));

export function FileReader({ file, path, api, request, narrow, close }: {
  file: ReaderFile; path: string; api: Api; request: Request; narrow: boolean; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const format = readerFormat(file);
  const type = filePresentation(file.name, file.format);
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const loading = format === 'docx' ? '正在准备 Word 预览…' : '正在加载预览…';

  useEffect(() => {
    if (!narrow) {
      closeButton.current?.focus({ preventScroll: true });
      return;
    }
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => element.close();
  }, [narrow]);

  const body = <>
    <header className="file-reader-heading">
      {narrow && <button type="button" ref={closeButton} className="icon-button"
        aria-label="返回上一界面" onClick={close}><ArrowLeft size={18} /></button>}
      <FileTypeIcon type={type} />
      <div className="file-reader-identity">
        <h2 id="file-reader-title" title={file.name}>{file.name}</h2>
        <small className="muted">{type.label}{file.size !== undefined && ' · ' + fileSizeLabel(file.size)}</small>
      </div>
      <a className="file-reader-download" href={path} download={file.name}>
        <Download size={16} aria-hidden="true" /><span>下载原件</span>
      </a>
      {!narrow && <button type="button" ref={closeButton} className="icon-button"
        aria-label="关闭预览" title="关闭预览" onClick={close}><X size={18} /></button>}
    </header>
    {failure ? <div className="file-reader-state">
      <p role="alert">{failure}</p>
      <button type="button" onClick={() => {
        closeButton.current?.focus({ preventScroll: true });
        setFailure('');
        setAttempt((value) => value + 1);
      }}>重新加载</button>
    </div> : format === 'unsupported' || !format ? <div className="file-reader-state">
      <p>此格式暂不支持预览。可以下载原件查看。</p>
    </div> : <Suspense fallback={<div className="file-reader-state" role="status">{loading}</div>}>
      {format === 'xlsx'
        ? <WorkbookReader key={attempt} url={path + '/preview/workbook'} api={api} onError={setFailure} />
        : <PDFFileReader key={attempt} url={path + '/preview/pdf'} loading={loading} request={request} onError={setFailure} />}
    </Suspense>}
  </>;

  return narrow
    ? <dialog ref={dialog} id="file-reader" className="file-reader file-reader-mobile" aria-labelledby="file-reader-title"
      onCancel={(event) => { event.preventDefault(); close(); }}>{body}</dialog>
    : <section id="file-reader" className="file-reader" aria-labelledby="file-reader-title"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          close();
        }
      }}>{body}</section>;
}
