import { Download, FileText } from 'lucide-react';

export type SharedFile = { index: number; name: string; size: number };
export type SharedContent = { title: string; messages: { role: 'user' | 'assistant'; html: string }[]; files: SharedFile[] };

export function shareFileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function SharedConversation({ content, download, downloading, preview }: {
  content: SharedContent;
  download?: (file: SharedFile) => void;
  downloading?: number;
  preview?: boolean;
}) {
  const Heading = preview ? 'h3' : 'h1';
  return <article className="shared-conversation">
    <Heading className="shared-title">{content.title}</Heading>
    <ol className="shared-messages" aria-label="分享的聊天记录">
      {content.messages.map(({ role, html }, index) => <li className="shared-message" key={index}>
        <p className="shared-role">{role === 'assistant' ? '助手' : '用户'}</p>
        {/* Both endpoints supply the same structural HTML projection. The server
            strips every attribute and escapes all message text before storage. */}
        <div className="shared-markdown" dangerouslySetInnerHTML={{ __html: html }} />
      </li>)}
    </ol>
    {content.files.length > 0 && <section className="shared-files" aria-label="分享的文件">
      <h2>文件</h2>
      <ul>{content.files.map((file) => <li key={file.index}>
        <FileText size={18} aria-hidden="true" />
        <span>{file.name} <small>{shareFileSize(file.size)}</small></span>
        {download && <button type="button" disabled={downloading !== undefined} onClick={() => download(file)}
          aria-label={'下载 ' + file.name}><Download size={16} aria-hidden="true" />{downloading === file.index ? '正在下载…' : '下载'}</button>}
      </li>)}</ul>
    </section>}
  </article>;
}
