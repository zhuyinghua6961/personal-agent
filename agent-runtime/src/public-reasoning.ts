// Keep the serialized event within the Go conversation worker's SSE frame limit.
const maxPayloadBytes = (1 << 20) - Buffer.byteLength('event: reasoning\ndata: \n\n');

export function publicReasoning(delta: unknown, apiKey?: string): { summary?: string } | undefined {
  if (!delta || typeof delta !== 'object') return;
  const status = Reflect.get(delta, 'reasoning_status');
  const raw = Reflect.get(delta, 'reasoning_summary');
  if (typeof raw !== 'string' && status !== 'in_progress') return;

  const summary = typeof raw === 'string' ? raw.trim() : '';
  const credential = /\b(?:authorization|bearer|api[ _-]?key|session[ _-]?(?:id|token)|cookie|password)\b|\b(?:sk-|eyJ)[\w.-]{8,}|https?:\/\//i;
  if (!summary || (apiKey && summary.includes(apiKey)) || credential.test(summary)) return {};

  const update = { summary: summary.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ') };
  return Buffer.byteLength(JSON.stringify(update)) <= maxPayloadBytes ? update : {};
}
