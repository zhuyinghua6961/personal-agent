import type { Model } from './contracts';

export const purposes = [
  { label: '聊天模型', key: 'chatEnabled', priority: false, connected: true },
  { label: '图片理解', key: 'visionPriority', priority: true, connected: true },
  { label: 'OCR（旧版）', key: 'ocrPriority', priority: true, connected: true },
  { label: 'Embedding', key: 'embedding', priority: false, connected: false },
  { label: 'Rerank', key: 'rerank', priority: false, connected: false },
  { label: '意图识别（Intent）', key: 'intentPriority', priority: true, connected: true },
  { label: '语音识别（ASR）', key: 'asr', priority: false, connected: false },
] as const;

export type Purpose = typeof purposes[number];

export function hasPurpose(model: Model, purpose: Purpose) {
  return purpose.key === 'chatEnabled' ? model.chatEnabled !== false : Boolean(model[purpose.key]);
}

export function addPurpose(model: Model, purpose: Purpose, priority: number): Model {
  return { ...model, [purpose.key]: purpose.priority ? priority : true };
}

export function removePurpose(model: Model, purpose: Purpose): Model {
  const result = { ...model };
  if (purpose.key === 'chatEnabled') result.chatEnabled = false;
  else delete result[purpose.key];
  return result;
}
