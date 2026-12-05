import { createContext, useContext } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeExternalLink, webEvidenceLink } from './links';
import type { WebSource } from './conversations';

type OpenSource = (source: WebSource, trigger: HTMLButtonElement) => void;
const webCitations = createContext<{ sources?: readonly WebSource[]; open?: OpenSource }>({});

function snapshotForLink(href: string, sources: readonly WebSource[]) {
  const safe = safeExternalLink(href);
  if (!safe) return undefined;
  const [url, fragment] = safe.split('#');
  const matches = sources.filter((source) => safeExternalLink(source.url).split('#')[0] === url);
  if (fragment?.startsWith('snapshot-')) return matches.find((source) => fragment === 'snapshot-' + source.snapshotId);
  if (matches.length === 1 && matches[0].snapshotId) return matches[0];
  return undefined;
}

const components: Components = {
  a: function Citation({ href, children }) {
    const { sources, open } = useContext(webCitations);
    const source = href && sources && snapshotForLink(href, sources);
    if (source && open) return <button className="web-source-trigger" type="button"
      aria-haspopup="dialog" onClick={(event) => open(source, event.currentTarget)}>{children}</button>;
    return href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
  },
  table: ({ children }) => <div className="markdown-scroll" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>,
  pre: ({ children }) => <pre tabIndex={0} aria-label="代码块">{children}</pre>,
};

export function AnswerMarkdown({ content, webSources, openSource, externalOnly = false }: {
  content: string;
  webSources?: readonly WebSource[];
  openSource?: OpenSource;
  externalOnly?: boolean;
}) {
  return <div className="answer-markdown">
    <webCitations.Provider value={{ sources: webSources, open: openSource }}>
      <Markdown skipHtml remarkPlugins={[remarkGfm]}
        disallowedElements={['img']}
        urlTransform={(value) => {
          if (!externalOnly && value.startsWith('/?')) {
            const query = new URLSearchParams(value.slice(2));
            const uuid = /^[0-9a-f-]{36}$/i;
            if (uuid.test(query.get('conversation') ?? '') && uuid.test(query.get('attachment') ?? '') &&
                /^[pl][1-9]\d*-[1-9]\d*$/.test(query.get('source') ?? '')) return value;
          }
          const href = safeExternalLink(value, true);
          if (webSources && /^https?:/i.test(href)) {
            if (snapshotForLink(href, webSources)) return href;
            if (href.includes('#snapshot-')) return '';
            const sameURL = webSources.filter((source) => safeExternalLink(source.url).split('#')[0] === href.split('#')[0]);
            if (sameURL.length > 1 && sameURL.some((source) => source.snapshotId)) return '';
            return webEvidenceLink(href, webSources);
          }
          return href;
        }}
        components={components}>{content}</Markdown>
    </webCitations.Provider>
  </div>;
}
