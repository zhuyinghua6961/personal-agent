export const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function isMessagePermalink(query: URLSearchParams) {
  return query.size === 2 && uuidPattern.test(query.get('conversation') ?? '') &&
    uuidPattern.test(query.get('message') ?? '');
}

export function safeExternalLink(value: string, allowMail = false) {
  try {
    const url = new URL(value);
    const valid = url.protocol === 'http:' || url.protocol === 'https:' || (allowMail && url.protocol === 'mailto:');
    return valid && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

export function webEvidenceLink(value: string, sources: readonly { url: string }[]) {
  const key = safeExternalLink(value).split('#')[0];
  if (!key) return '';
  const source = sources.find(({ url }) => safeExternalLink(url).split('#')[0] === key);
  return source ? safeExternalLink(source.url) : '';
}
