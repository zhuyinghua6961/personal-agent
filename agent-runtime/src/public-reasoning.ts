export function publicReasoning(delta: unknown, apiKey?: string): { summary?: string } | undefined {
  if (!delta || typeof delta !== 'object') return;
  const status = Reflect.get(delta, 'reasoning_status');
  const raw = Reflect.get(delta, 'reasoning_summary');
  if (typeof raw !== 'string' && status !== 'in_progress') return;

  const summary = typeof raw === 'string' ? raw.trim() : '';
  const credential = /\b(?:authorization|bearer|api[ _-]?key|session[ _-]?(?:id|token)|cookie|password)\b|\b(?:sk-|eyJ)[\w.-]{8,}|https?:\/\//i;
  if (!summary || (apiKey && summary.includes(apiKey)) || credential.test(summary)) return {};
  return { summary: [...summary.replace(/[\x00-\x1f\x7f]/g, ' ')].slice(0, 150).join('') };
}
