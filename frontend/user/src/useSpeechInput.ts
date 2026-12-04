import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError, type Api } from './conversations';
const processorURL = import.meta.env.BASE_URL + 'speech-processor.js';

const maxSeconds = 120;
const wavRate = 16_000;

type Capture = {
  abort: AbortController;
  context?: AudioContext;
  stream?: MediaStream;
  processor?: AudioWorkletNode;
  timer?: number;
  chunks: Float32Array[];
  samples: number;
};
type SpeechState = {
  phase: 'idle' | 'permission' | 'recording' | 'transcribing';
  message?: string;
  error?: boolean;
};

function stopCapture(capture: Capture) {
  window.clearInterval(capture.timer);
  capture.stream?.getTracks().forEach((track) => track.stop());
  capture.processor?.port.close();
  if (capture.context && capture.context.state !== 'closed') void capture.context.close().catch(() => {});
  capture.context = undefined;
  capture.stream = undefined;
  capture.processor = undefined;
}

async function speechWAV({ chunks, samples }: Capture, sampleRate: number) {
  const offline = new OfflineAudioContext(1, Math.max(1, Math.floor(samples * wavRate / sampleRate)), wavRate);
  const input = offline.createBuffer(1, samples, sampleRate);
  const channel = input.getChannelData(0);
  let offset = 0;
  for (const chunk of chunks) {
    channel.set(chunk, offset);
    offset += chunk.length;
  }
  chunks.length = 0;
  const source = offline.createBufferSource();
  source.buffer = input;
  source.connect(offline.destination);
  source.start();
  const audio = (await offline.startRendering()).getChannelData(0);
  const wav = new DataView(new ArrayBuffer(44 + audio.length * 2));
  const tag = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) wav.setUint8(offset + index, text.charCodeAt(index));
  };
  tag(0, 'RIFF');
  wav.setUint32(4, wav.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, wavRate, true);
  wav.setUint32(28, wavRate * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  tag(36, 'data');
  wav.setUint32(40, audio.length * 2, true);
  for (let index = 0; index < audio.length; index++) {
    const sample = Math.max(-1, Math.min(1, audio[index]));
    wav.setInt16(44 + index * 2, sample * (sample < 0 ? 32768 : 32767), true);
  }
  return new Blob([wav.buffer], { type: 'audio/wav' });
}

function captureMessage(error: unknown) {
  if (error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)) {
    return '麦克风权限未开启。请在浏览器的站点设置中允许访问后重试。';
  }
  return '麦克风不可用。请检查设备后重试。';
}

export function useSpeechInput(api: Api, sending: boolean, insert: (text: string) => void,
  moveFocus: (destination: 'cancel' | 'mic') => void) {
  const active = useRef<Capture | null>(null);
  const [state, setState] = useState<SpeechState>({ phase: 'idle' });
  const [seconds, setSeconds] = useState(0);

  function dispose() {
    const capture = active.current;
    active.current = null;
    if (!capture) return;
    capture.abort.abort();
    stopCapture(capture);
    capture.chunks.length = 0;
  }

  function cancel() {
    if (!active.current) return;
    moveFocus('mic');
    dispose();
    setState({ phase: 'idle', message: '已取消语音输入。' });
  }

  useLayoutEffect(() => {
    window.addEventListener('pagehide', cancel);
    return () => {
      window.removeEventListener('pagehide', cancel);
      dispose();
    };
  }, []);

  useLayoutEffect(() => {
    if (sending) cancel();
  }, [sending]);

  function fail(message: string) {
    moveFocus('mic');
    setState({ phase: 'idle', message, error: true });
  }

  async function finish(capture: Capture) {
    const sampleRate = capture.context?.sampleRate;
    if (active.current !== capture || !sampleRate) return;
    stopCapture(capture);
    moveFocus('cancel');
    setState({ phase: 'transcribing' });
    const deadline = AbortSignal.timeout(250_000);
    const signal = AbortSignal.any([capture.abort.signal, deadline]);
    try {
      if (!capture.samples) {
        fail('没有录到语音。请重新录音。');
        return;
      }
      const wav = await speechWAV(capture, sampleRate);
      signal.throwIfAborted();
      const body = new FormData();
      body.set('file', wav, 'recording.wav');
      const { text } = await api<{ text: string }>('/v1/speech/transcriptions', { method: 'POST', body, signal });
      if (active.current !== capture) return;
      signal.throwIfAborted();
      if (!text?.trim()) {
        fail('没有识别到文字。请靠近麦克风再试一次。');
        return;
      }
      insert(text);
      setState({ phase: 'idle', message: '转写已加入草稿。' });
    } catch (error) {
      if (active.current !== capture) return;
      const message = deadline.aborted || (error instanceof ApiError && [408, 504].includes(error.status))
        ? '语音识别超时。请缩短录音后重试。'
        : error instanceof ApiError && error.code?.startsWith('ASR_') ? error.message : '语音识别失败，请稍后再试。';
      fail(message);
    } finally {
      if (active.current === capture) dispose();
    }
  }

  async function start() {
    if (active.current) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      fail('当前浏览器无法录音。请使用支持麦克风的浏览器并通过 HTTPS 打开。');
      return;
    }
    const capture: Capture = { abort: new AbortController(), chunks: [], samples: 0 };
    active.current = capture;
    setState({ phase: 'permission' });
    setSeconds(0);
    try {
      const context = new AudioContext();
      capture.context = context;
      // Safari requires resume to start within the click gesture.
      await Promise.all([
        context.resume(),
        context.audioWorklet.addModule(processorURL),
        navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then((stream) => {
          if (active.current !== capture) stream.getTracks().forEach((track) => track.stop());
          else capture.stream = stream;
        }),
      ]);
      if (active.current !== capture || !capture.stream) return;
      const stream = capture.stream;
      const processor = new AudioWorkletNode(context, 'speech-capture', { channelCount: 1, channelCountMode: 'explicit' });
      capture.processor = processor;
      const limit = maxSeconds * context.sampleRate;
      processor.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        if (active.current !== capture || !capture.context) return;
        const samples = data.subarray(0, limit - capture.samples);
        capture.chunks.push(samples);
        capture.samples += samples.length;
        if (capture.samples >= limit) void finish(capture);
      };
      const interrupted = () => {
        if (active.current !== capture || !capture.context) return;
        dispose();
        fail('录音已中断。请检查麦克风后重试。');
      };
      stream.getAudioTracks().forEach((track) => track.addEventListener('ended', interrupted, { once: true }));
      processor.onprocessorerror = interrupted;
      context.createMediaStreamSource(stream).connect(processor);
      processor.connect(context.destination);
      const started = performance.now();
      capture.timer = window.setInterval(() => {
        const elapsed = Math.floor((performance.now() - started) / 1000);
        setSeconds(Math.min(elapsed, maxSeconds));
        if (elapsed >= maxSeconds) void finish(capture);
      }, 200);
      setState({ phase: 'recording' });
    } catch (error) {
      if (active.current !== capture) return;
      dispose();
      fail(captureMessage(error));
    }
  }

  return { state, seconds, start, cancel, finish: () => { if (active.current) void finish(active.current); } };
}
