export type WebFailureInfo = {
  message: string;
  hint?: string;
};

const browserFailures: Record<string, WebFailureInfo> = {
  BROWSER_LOGIN_REQUIRED: {
    message: '该网页需要登录，内置浏览器不携带登录态',
    hint: '可在系统浏览器中打开查看，或将公开内容导出后继续对话。',
  },
  BROWSER_URL_BLOCKED: {
    message: '目标网址或跳转地址受限，已阻止访问',
    hint: '内置浏览器仅支持公开 HTTPS 网页，不访问内网、本机或含凭据参数的链接。',
  },
  BROWSER_NO_TEXT: {
    message: '页面未提取到可读取的正文内容',
    hint: '目标页面可能是纯图片、反爬拦截页，或内容在时限内未加载完成。',
  },
  BROWSER_TIMEOUT: {
    message: '浏览器读取网页超时',
    hint: '目标站点响应较慢，可稍后重试或在系统浏览器中查看原网页。',
  },
  BROWSER_NOT_ALLOWED: {
    message: '本轮不允许联网，已停止浏览器读取',
  },
  BROWSER_SOURCE_UNAVAILABLE: {
    message: '该网页来源不在当前轮次允许的链接范围内',
  },
  BROWSER_LIMIT: {
    message: '页面体积或请求数超出浏览器读取限额',
  },
  BROWSER_BUSY: {
    message: '内置浏览器正在读取其他网页，请稍后重试',
  },
  BROWSER_INVALID_RESULT: {
    message: '网页读取结果校验未通过',
  },
  BROWSER_PAGE_UNAVAILABLE: {
    message: '无法打开或读取该网页',
    hint: '站点可能暂时不可达、返回非 HTML 页面或发生了异常跳转。',
  },
};

export function browserFailureInfo(code?: string): WebFailureInfo | undefined {
  if (!code) return undefined;
  if (Object.hasOwn(browserFailures, code)) return browserFailures[code];
  if (code.startsWith('BROWSER_')) return { message: '内置浏览器未能读取该网页' };
  return undefined;
}

export function webSourceCaptureLabel(source: { captureMethod?: string; kind?: string }): string {
  if (source.captureMethod === 'desktop_browser') return '浏览器读取';
  if (source.kind === 'search_summary') return '搜索摘要';
  return '页面正文';
}

export function formatWebSourceHost(raw?: string): string {
  if (!raw || raw.includes('[已脱敏]')) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./iu, '');
  } catch {
    return '';
  }
}

export function formatWebSourceTarget(raw?: string): string {
  if (!raw || raw.includes('[已脱敏]')) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.replace(/^www\./iu, '');
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/u, '') : '';
    const combined = host + path;
    return combined.length > 64 ? combined.slice(0, 63) + '…' : combined;
  } catch {
    return '';
  }
}

export function formatBrowserSnapshotParagraphs(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function isRedundantWebResultCount(stage?: string, result?: string): boolean {
  if (stage !== 'web_browser' && stage !== 'web_fetch') return false;
  if (!result) return false;
  return /^返回\s*\d+\s*个来源$/u.test(result.trim());
}

export function stripSnapshotFragment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && /^#snapshot-/iu.test(parsed.hash)) {
      parsed.hash = '';
      return parsed.href;
    }
    return trimmed;
  } catch {
    return trimmed.replace(/#snapshot-[^#\s]+$/iu, '');
  }
}

export function normalizeComparableWebUrl(raw?: string): string {
  if (!raw || raw.includes('[已脱敏]')) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/u, '') : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

export function isPlainPrimaryClick(event: {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  button: number;
}): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function primaryExternalModifierLabel(): '⌘' | 'Ctrl' {
  if (typeof navigator === 'undefined') return 'Ctrl';
  const platform = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
  return /mac|iphone|ipad|ipod/iu.test(platform) ? '⌘' : 'Ctrl';
}
