import { createContext, isValidElement, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import go from 'highlight.js/lib/languages/go';
import bash from 'highlight.js/lib/languages/bash';
import json from 'highlight.js/lib/languages/json';
import sql from 'highlight.js/lib/languages/sql';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import markdown from 'highlight.js/lib/languages/markdown';
import diff from 'highlight.js/lib/languages/diff';
import { parseDocumentLocation } from './DocumentPreview';
import { isMessagePermalink, safeExternalLink, webEvidenceLink } from './links';
import type { WebSource } from './conversations';
import { isPlainPrimaryClick, primaryExternalModifierLabel, stripSnapshotFragment } from './webSourceFormat';
import { showToast } from '../../toast';

hljs.registerLanguage('javascript', javascript);
hljs.registerAliases(['js', 'jsx'], { languageName: 'javascript' });
hljs.registerLanguage('typescript', typescript);
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerLanguage('python', python);
hljs.registerAliases(['py'], { languageName: 'python' });
hljs.registerLanguage('go', go);
hljs.registerAliases(['golang'], { languageName: 'go' });
hljs.registerLanguage('bash', bash);
hljs.registerAliases(['sh', 'shell', 'zsh'], { languageName: 'bash' });
hljs.registerLanguage('json', json);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('css', css);
hljs.registerLanguage('xml', xml);
hljs.registerAliases(['html'], { languageName: 'xml' });
hljs.registerLanguage('yaml', yaml);
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerLanguage('markdown', markdown);
hljs.registerAliases(['md'], { languageName: 'markdown' });
hljs.registerLanguage('diff', diff);

type OpenSource = (source: WebSource, trigger: HTMLButtonElement) => void;
type OpenInAppBrowser = (url: string, source?: WebSource) => void;
const webCitations = createContext<{
  sources?: readonly WebSource[];
  open?: OpenSource;
  openInAppBrowser?: OpenInAppBrowser;
  highlightCode: boolean;
}>({ highlightCode: true });

function snapshotForLink(href: string, sources: readonly WebSource[]) {
  const safe = safeExternalLink(href);
  if (!safe) return undefined;
  const [url, fragment] = safe.split('#');
  const matches = sources.filter((source) => safeExternalLink(source.url).split('#')[0] === url);
  if (fragment?.startsWith('snapshot-')) return matches.find((source) => fragment === 'snapshot-' + source.snapshotId);
  if (matches.length === 1 && matches[0].snapshotId) return matches[0];
  return undefined;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const { highlightCode } = useContext(webCitations);
  const child = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : undefined;
  const match = /language-([\w-]+)/i.exec(child?.props.className ?? '');
  const language = match?.[1]?.toLowerCase() ?? '';
  const raw = extractText(child ? child.props.children : children).replace(/\n$/, '');

  const highlighted = useMemo(() => {
    if (highlightCode && language && hljs.getLanguage(language) && raw.length <= 50_000) {
      try {
        return hljs.highlight(raw, { language, ignoreIllegals: true }).value;
      } catch {
        // A grammar failure still leaves the original code available.
      }
    }
  }, [highlightCode, language, raw]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      showToast('代码已复制');
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast('复制失败，请手动选中复制', 'error');
    }
  }

  return <div className="code-card">
    <div className="code-card-header">
      <span className="code-card-lang">{language || 'text'}</span>
      <button type="button" className="code-card-copy" aria-label="复制代码" onClick={() => void copy()}>
        {copied ? <><Check size={14} aria-hidden="true" /><span>已复制</span></> : <><Copy size={14} aria-hidden="true" /><span>复制</span></>}
      </button>
    </div>
    <pre tabIndex={0} aria-label="代码块">
      {highlighted != null
        ? <code className={language ? `hljs language-${language}` : 'hljs'} dangerouslySetInnerHTML={{ __html: highlighted }} />
        : <code>{raw}</code>}
    </pre>
  </div>;
}

const components: Components = {
  a: function Citation({ href, children }) {
    const { sources, open, openInAppBrowser } = useContext(webCitations);
    const source = href && sources ? snapshotForLink(href, sources) : undefined;
    const redacted = Boolean(
      source?.url.includes('[已脱敏]') || href?.includes('[已脱敏]') || href?.includes('%5B%E5%B7%B2%E8%84%B1%E6%95%8F%5D'),
    );
    if (openInAppBrowser && href && !redacted && /^https?:/iu.test(href)) {
      const cleanHref = stripSnapshotFragment(href);
      const mod = primaryExternalModifierLabel();
      return (
        <a
          href={cleanHref}
          target="_blank"
          rel="noopener noreferrer"
          title={`点击在侧栏打开，${mod}+点击在系统浏览器打开`}
          onClick={(event) => {
            if (!isPlainPrimaryClick(event)) return;
            event.preventDefault();
            openInAppBrowser(cleanHref, source || undefined);
          }}
        >
          {children}
        </a>
      );
    }
    if (source && open) return <button className="web-source-trigger" type="button"
      aria-haspopup="dialog" onClick={(event) => open(source, event.currentTarget)}>{children}</button>;
    return href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
  },
  table: ({ children }) => <div className="markdown-scroll" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

export function AnswerMarkdown({
  content, webSources, openSource, openInAppBrowser, externalOnly = false, citationUrls, highlightCode = true,
}: {
  content: string;
  webSources?: readonly WebSource[];
  openSource?: OpenSource;
  openInAppBrowser?: OpenInAppBrowser;
  externalOnly?: boolean;
  citationUrls?: readonly string[];
  highlightCode?: boolean;
}) {
  return <div className="answer-markdown">
    <webCitations.Provider value={{ sources: webSources, open: openSource, openInAppBrowser, highlightCode }}>
      <Markdown skipHtml remarkPlugins={[remarkGfm]}
        disallowedElements={['img']}
        urlTransform={(value) => {
          if (citationUrls && !citationUrls.includes(value)) return '';
          if (!externalOnly && value.startsWith('/?')) {
            const query = new URLSearchParams(value.slice(2));
            if (parseDocumentLocation(query) || isMessagePermalink(query)) return value;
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
