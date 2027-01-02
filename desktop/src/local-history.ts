import type { FileOutput, LocalExecution } from '../../frontend/user/src/desktopLocal/contract';
import type { ModelRun } from './local-model-contract';

const hidden = '[已脱敏]';
export const COMMAND_OUTPUT_LIMIT = 64 * 1024;
export const BASH_OUTPUT_LIMIT = 256 * 1024;
const credential = String.raw`(?:[a-z][a-z0-9]*[_-]){0,5}(?:api[_-]?key|(?:access|refresh|session|auth)[_-]?token|token|secret(?:[_-]?key|[_-]?access[_-]?key)?|password|passwd|authorization|cookie|signature)`;
const assigned = new RegExp(String.raw`(?<![\w-])((?:--)?${credential}["']?\s*[:=]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s"'&,;}]+)`, 'giu');
const flags = new RegExp(String.raw`(--${credential}[ \t]+)("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s]+)`, 'giu');
function maskField(_match: string, key: string, value: string) {
  const quote = value?.[0];
  return key + (quote === '"' || quote === "'" ? quote + hidden + quote : hidden);
}
const sensitiveKey = new RegExp('^' + credential + '$', 'iu');
const sensitiveFlag = new RegExp('^--' + credential + '$', 'iu');

export function redact(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gu, hidden)
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)[ \t]*:[ \t]*)[^\r\n]+/giu, '$1' + hidden)
    .replace(/(\bBearer[ \t]+)[^\s"']+/giu, '$1' + hidden)
    .replace(/(\bBasic[ \t]+)[A-Za-z0-9+/]{8,}={0,2}(?=\s|$)/gu, '$1' + hidden)
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1' + hidden + '@')
    .replace(assigned, maskField)
    .replace(flags, maskField)
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|github_pat_[\w]{8,}|xox[baprs]-[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|AIza[\w-]{20,}|eyJ[\w-]+\.eyJ[\w-]+(?:\.[\w-]*)?)/gu, hidden);
}

export function redactValue<T>(value: T, depth = 0): T {
  if (depth > 40) return hidden as T;
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) {
    return value.map((item, index) => typeof value[index - 1] === 'string' && sensitiveFlag.test(value[index - 1])
      ? hidden : redactValue(item, depth + 1)) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [redact(key), sensitiveKey.test(key) ? hidden : redactValue(entry, depth + 1)])) as T;
  }
  return value;
}

export function displayResult(value: unknown) {
  if (value === undefined) return {};
  const text = JSON.stringify(redactValue(value), null, 2);
  return { result: text.slice(0, 6000), resultTruncated: text.length > 6000 };
}

function terminalText(value = '', limit = COMMAND_OUTPUT_LIMIT) {
  const text = redact(value);
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return { text, truncated: false };
  // Stream mode discards an incomplete UTF-8 character at the byte boundary.
  return { text: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }), truncated: true };
}

export function historyExecution(record: LocalExecution): LocalExecution {
  const { command, change, call } = record;
  const clean: LocalExecution = {
    ...record,
    events: record.events.map((event) => ({ ...event, message: event.message && redact(event.message) })),
    results: record.results.map((result) => ({ ...result, message: result.message && redact(result.message) })),
  };
  if (change) clean.change = redactValue(change);
  if (call) clean.call = redactValue(call);
  if (!command) return clean;
  const { process, spec } = command;
  const filteredSpec = redactValue(spec);
  const recordCommand = { ...command, spec: filteredSpec,
    specRedacted: command.specRedacted || JSON.stringify(spec) !== JSON.stringify(filteredSpec) };
  if (process) {
    const limit = spec.tool === 'bash_readonly' ? BASH_OUTPUT_LIMIT : COMMAND_OUTPUT_LIMIT;
    const { stdout, stderr, ...metadata } = process;
    const out = terminalText(stdout, limit);
    const err = terminalText(stderr, limit);
    recordCommand.process = { ...redactValue(metadata), stdout: out.text, stderr: err.text,
      stdoutTruncated: process.stdoutTruncated || out.truncated, stderrTruncated: process.stderrTruncated || err.truncated,
      stdoutRedacted: process.stdoutRedacted || out.text !== (stdout ?? '') };
  }
  return { ...clean, command: recordCommand };
}

export function visibleExecution(record: LocalExecution): LocalExecution {
  const { checkpoint: _checkpoint, ...visible } = historyExecution(record);
  return redactValue(visible);
}

export function visibleFileOutput(output?: FileOutput): FileOutput | undefined {
  return redactValue(output);
}

export function historyModelRun(run: ModelRun): ModelRun {
  return {
    ...run,
    message: run.message && redact(run.message),
    selectedSkill: redactValue(run.selectedSkill),
    rounds: run.rounds.map(({ text, steps }) => ({
      text: redact(text),
      steps: steps.map((step) => {
        const { historyResult, ...saved } = step;
        const args = visibleArguments(step.call.arguments);
        return { ...saved, argumentsRedacted: saved.argumentsRedacted || args !== saved.call.arguments,
          call: { ...saved.call, arguments: args }, result: historyResult ?? redactValue(saved.result), reference: redactValue(saved.reference) };
      }),
    })),
  };
}

export function visibleArguments(args: string) {
  try {
    const parsed = JSON.parse(args);
    const safe = redactValue(parsed);
    if (JSON.stringify(parsed) !== JSON.stringify(safe)) return JSON.stringify(safe);
  } catch {
    return redact(args);
  }
  return args;
}
