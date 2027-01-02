import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { WebContentsView, session, type WebContents } from 'electron';
import { browserEgress, browserURL } from './local-browser-egress';
import { LocalExecutionError } from './local-execution';
import { redact } from './local-history';
export type LocalBrowserResult = { finalUrl: string; title: string; text: string; clipped: boolean };
export type LocalBrowserReadOutcome = { result: LocalBrowserResult; screenshot?: Buffer };
export type ExtractedPageContent = { text: string; title: string; clipped: boolean; login: boolean };

const resources = new Set(['mainFrame', 'stylesheet', 'script', 'image', 'font', 'xhr', 'other']);
const passwordInputCheckScript = `(() => {
  const inputs = document.querySelectorAll('input[type="password"]');
  for (const el of inputs) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.getClientRects().length === 0) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    return true;
  }
  return false;
})()`;

const extractionScript = `(() => {
  const body = document.querySelector('main, [role=main], article') ?? document.body;
  if (!body) return { text: '', title: document.title };
  if (body.querySelector('input[type=password]') && body.innerText.trim().length < 1500) {
    return { title: document.title, text: '', login: true };
  }
  if (body.matches('[aria-busy=true]') || body.querySelector('[aria-busy=true]')) {
    return { text: '', title: document.title };
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const parts = [];
  let length = 0, previous, seen = 0;
  while (walker.nextNode() && seen++ < 30000 && length < 32000) {
    const node = walker.currentNode;
    const el = node.parentElement;
    const text = node.textContent.trim();
    if (!text || !el || el.closest('nav,footer,header,aside,form,script,style,noscript,template,[aria-hidden=true],[hidden]') ||
      el.getClientRects().length === 0 || getComputedStyle(el).visibility !== 'visible') continue;
    const block = el.closest('p,li,tr,h1,h2,h3,h4,h5,h6,pre,section,div');
    parts.push((previous === block ? ' ' : '\\n') + text.slice(0, 32000 - length));
    length += text.length + 1;
    previous = block;
  }
  const text = parts.join('').trim();
  return {
    title: document.title.slice(0, 512),
    clipped: seen >= 30000 || length >= 32000,
    text: /^(loading|please wait|加载中)[. …。]*$/i.test(text) ? '' : text
  };
})()`;

export async function hasVisiblePasswordInput(contents: WebContents): Promise<boolean> {
  if (contents.isDestroyed()) return true;
  try {
    return Boolean(await contents.executeJavaScriptInIsolatedWorld(1002, [{ code: passwordInputCheckScript }]));
  } catch {
    return true;
  }
}

export async function extractPageContent(contents: WebContents): Promise<ExtractedPageContent> {
  const raw = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: extractionScript }]) as {
    text?: string;
    title?: string;
    clipped?: boolean;
    login?: boolean;
  } | null;
  return {
    text: typeof raw?.text === 'string' ? raw.text : '',
    title: typeof raw?.title === 'string' ? raw.title : '',
    clipped: Boolean(raw?.clipped),
    login: Boolean(raw?.login),
  };
}

export async function captureViewportJpeg(
  contents: WebContents,
  options: { maxWidth?: number; quality?: number; maxBytes?: number } = {},
): Promise<Buffer | undefined> {
  if (contents.isDestroyed()) return undefined;
  if (await hasVisiblePasswordInput(contents)) return undefined;
  try {
    const image = await contents.capturePage();
    if (contents.isDestroyed() || image.isEmpty()) return undefined;
    const maxWidth = options.maxWidth ?? 1280;
    const quality = options.quality ?? 76;
    const maxBytes = options.maxBytes ?? 1_500_000;
    let sized = image.getSize().width > maxWidth ? image.resize({ width: maxWidth }) : image;
    let jpeg = sized.toJPEG(quality);
    if (jpeg.byteLength > maxBytes) {
      const narrower = Math.min(maxWidth, 1080);
      sized = image.getSize().width > narrower ? image.resize({ width: narrower }) : image;
      jpeg = sized.toJPEG(Math.min(quality, 62));
    }
    return jpeg.byteLength > 0 ? jpeg : undefined;
  } catch {
    return undefined;
  }
}

export class LocalBrowser {
  private active = false;

  async read(raw: string, signal: AbortSignal): Promise<LocalBrowserResult> {
    const { result } = await this.readWithScreenshot(raw, signal);
    return result;
  }

  async readWithScreenshot(raw: string, signal: AbortSignal): Promise<LocalBrowserReadOutcome> {
    const address = browserURL(raw);
    if (!address) throw new LocalExecutionError('BROWSER_URL_BLOCKED', '这个地址不能在本机浏览器中读取。');
    if (this.active) throw new LocalExecutionError('BROWSER_BUSY', '本机浏览器正在读取另一个页面。');
    this.active = true;
    try {
      return await this.render(address, signal);
    } finally {
      this.active = false;
    }
  }

  private async render(address: URL, signal: AbortSignal): Promise<LocalBrowserReadOutcome> {
    const egress = await browserEgress(signal);
    const partition = session.fromPartition('local-browser-' + randomUUID(), { cache: false });
    let view: WebContentsView | undefined;
    const stop = () => {
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
      egress.close();
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const proxy = `127.0.0.1:${egress.port}`;
      await partition.setProxy({ mode: 'fixed_servers', proxyRules: proxy, proxyBypassRules: '<-loopback>' });
      await partition.closeAllConnections();
      signal.throwIfAborted();
      const route = await partition.resolveProxy(address.href);
      if (route !== `PROXY ${proxy}`) {
        throw new LocalExecutionError('BROWSER_URL_BLOCKED', '浏览器的受控网络出口不可用。');
      }
      partition.setPermissionCheckHandler(() => false);
      partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
      partition.on('will-download', denyDownload);
      let requests = 0, documents = 0, blocked = false, limited = false;
      let mainResponse: { url: string; html: boolean } | undefined;
      let mainHost = address.hostname;
      partition.webRequest.onBeforeRequest((details, respond) => {
        const main = details.resourceType === 'mainFrame';
        if (++requests > 160 || main && ++documents > 8) limited = true;
        const target = browserURL(details.url);
        if (main && target) mainHost = target.hostname;
        const allowed = Boolean(target) && resources.has(details.resourceType) && ['GET', 'HEAD'].includes(details.method);
        if (main && !allowed) blocked = true;
        respond({ cancel: !allowed || limited || signal.aborted });
      });
      partition.webRequest.onBeforeSendHeaders((details, respond) => {
        const headers = details.requestHeaders;
        for (const key of Object.keys(headers)) {
          if (['authorization', 'cookie', 'referer'].includes(key.toLowerCase())) delete headers[key];
        }
        respond({ requestHeaders: headers });
      });
      partition.webRequest.onHeadersReceived((details, respond) => {
        if (details.resourceType === 'mainFrame' && (details.statusCode < 300 || details.statusCode >= 400)) {
          const type = Object.entries(details.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === 'content-type');
          mainResponse = { url: details.url, html: details.statusCode >= 200 && details.statusCode < 300 &&
            /^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(type?.[1][0] ?? '') };
        }
        respond({});
      });
      view = new WebContentsView({ webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        backgroundThrottling: false, navigateOnDragDrop: false, webviewTag: false, spellcheck: false,
      } });
      const contents = view.webContents;
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('login', event => event.preventDefault());
      contents.on('select-client-certificate', (event, _url, _certificates, respond) => {
        event.preventDefault();
        // Electron accepts an omitted certificate to decline selection.
        (respond as (certificate?: Electron.Certificate) => void)();
      });
      contents.on('will-redirect', (event) => {
        if (!browserURL(event.url)) {
          blocked = true;
          event.preventDefault();
        }
      });
      contents.on('will-frame-navigate', event => event.preventDefault());
      const failures = () => {
        signal.throwIfAborted();
        if (limited || egress.limited()) throw new LocalExecutionError('BROWSER_LIMIT', '页面超出浏览器的读取限额。');
        if (blocked || egress.blocked(mainHost)) {
          throw new LocalExecutionError('BROWSER_URL_BLOCKED', '页面的网络目标受到限制。');
        }
      };
      await contents.loadURL(address.href).catch(() => {
        failures();
        throw new LocalExecutionError('BROWSER_PAGE_UNAVAILABLE', '浏览器无法打开该网页。');
      });
      failures();
      const final = browserURL(contents.getURL());
      if (!final || !mainResponse?.html || mainResponse.url !== final.href.split('#')[0]) {
        throw new LocalExecutionError('BROWSER_PAGE_UNAVAILABLE', '网页没有返回可读取的 HTML。');
      }
      let previous = '';
      const contentWaitStarted = performance.now();
      for (;;) {
        failures();
        const page = await extractPageContent(contents);
        if (page.login) throw new LocalExecutionError('BROWSER_LOGIN_REQUIRED', '该网页需要登录。');
        if (page.text && page.text === previous) {
          failures();
          if (contents.getURL().split('#')[0] !== final.href.split('#')[0]) {
            throw new LocalExecutionError('BROWSER_PAGE_UNAVAILABLE', '网页在读取时发生了导航。');
          }
          const result = boundBrowserResult(final.origin + final.pathname, page.title || final.hostname, page.text, Boolean(page.clipped));
          const screenshot = await captureViewportJpeg(contents, { maxWidth: 1280, quality: 76 });
          return { result, screenshot };
        }
        previous = page.text ?? '';
        if (!previous && performance.now() - contentWaitStarted >= 5000) {
          throw new LocalExecutionError('BROWSER_NO_TEXT', '网页没有可读取的正文。');
        }
        await delay(350, undefined, { signal });
      }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      partition.removeListener('will-download', denyDownload);
      partition.webRequest.onBeforeRequest(null);
      partition.webRequest.onBeforeSendHeaders(null);
      partition.webRequest.onHeadersReceived(null);
      await Promise.allSettled([partition.closeAllConnections(), partition.clearData()]);
    }
  }
}

function denyDownload(event: Electron.Event) {
  event.preventDefault();
}

export function boundBrowserResult(finalUrl: string, pageTitle: string, body: string, clipped: boolean): LocalBrowserResult {
  const title = [...redact(pageTitle).replaceAll('\0', '').trim()].slice(0, 512).join('') || new URL(finalUrl).hostname;
  const text = redact(body).replaceAll('\0', '').trim();
  const points = [...text];
  let lower = 0, upper = points.length;
  const result = { finalUrl, title, text: '', clipped };
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    result.text = points.slice(0, middle).join('');
    result.clipped = clipped || middle < points.length;
    if (Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024) lower = middle;
    else upper = middle - 1;
  }
  result.text = points.slice(0, lower).join('');
  result.clipped = clipped || lower < points.length;
  if (!result.text) throw new LocalExecutionError('BROWSER_NO_TEXT', '网页没有可回传的正文。');
  return result;
}
