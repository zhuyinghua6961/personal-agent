import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../../dialog';
import { FileTypeIcon, filePresentation } from '../FileTypeIcon';
import type { ArtifactPreview } from './contract';
import '../file-reader.css';

const PDFFileReader = lazy(() => import('../PDFFileReader'));

export function LocalArtifactPreview({ file, loading, error, name, close }: {
  file?: ArtifactPreview; loading: boolean; error: string; name: string; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [previewError, setPreviewError] = useState('');
  const [imageURL, setImageURL] = useState('');
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus();
    return () => element.close();
  }, []);
  useEffect(() => bindDialogLightDismiss(dialog.current!, close), [close]);
  useEffect(() => {
    if (!file?.mime.startsWith('image/')) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type: file.mime }));
    setImageURL(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return <dialog className="file-reader file-reader-mobile local-preview" ref={dialog} aria-labelledby="local-preview-title"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <header className="file-reader-heading">
      <FileTypeIcon type={filePresentation(name)} />
      <div className="file-reader-identity"><h2 id="local-preview-title">{name}</h2></div>
      <button type="button" className="icon-button" ref={closeButton} aria-label="关闭预览" onClick={close}><X size={18} /></button>
    </header>
    {loading ? <p className="file-reader-state" role="status">正在加载预览…</p>
      : error || previewError ? <p className="file-reader-state" role="alert">{error || previewError}</p>
      : file?.mime === 'application/pdf' ? <Suspense fallback={<p className="file-reader-state" role="status">正在加载 PDF…</p>}>
        <PDFFileReader data={file.bytes} loading="正在加载 PDF…" onError={setPreviewError} />
      </Suspense> : file?.mime.startsWith('text/') ? <pre className="local-preview-text" tabIndex={0}>{new TextDecoder().decode(file.bytes)}</pre>
      : imageURL && <img className="local-preview-image" src={imageURL} alt={name} onError={() => setPreviewError('无法预览此图片。')} />}
  </dialog>;
}
