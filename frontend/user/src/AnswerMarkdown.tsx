import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function AnswerMarkdown({ content }: { content: string }) {
  return <div className="answer-markdown">
    <Markdown skipHtml remarkPlugins={[remarkGfm]}
      disallowedElements={['img']}
      urlTransform={(value) => {
        if (value.startsWith('/?')) {
          const query = new URLSearchParams(value.slice(2));
          const uuid = /^[0-9a-f-]{36}$/i;
          if (uuid.test(query.get('conversation') ?? '') && uuid.test(query.get('attachment') ?? '') &&
              /^[pl][1-9]\d*-[1-9]\d*$/.test(query.get('source') ?? '')) return value;
        }
        try {
          const url = new URL(value);
          return ['http:', 'https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
        } catch {
          return '';
        }
      }}
      components={{
        a: ({ href, children }) => href
          ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
        table: ({ children }) => <div className="markdown-scroll" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>,
        pre: ({ children }) => <pre tabIndex={0} aria-label="代码块">{children}</pre>,
      }}>{content}</Markdown>
  </div>;
}
