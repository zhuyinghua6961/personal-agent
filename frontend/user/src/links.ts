export function safeExternalLink(value: string, allowMail = false) {
  try {
    const url = new URL(value);
    const valid = url.protocol === 'http:' || url.protocol === 'https:' || (allowMail && url.protocol === 'mailto:');
    return valid && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}
