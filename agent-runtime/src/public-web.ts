export function safeSource(source: { url: string; title?: string }) {
  if (source.url.length > 2048) return undefined;
  const url = URL.parse(source.url);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined;
  return { url: url.href, title: source.title?.slice(0, 240) || url.hostname };
}
