/** @param {ReadableStream<Uint8Array>} body */
export async function* readEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += decoder.decode(Uint8Array.from(value), { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const lines = pending.slice(0, boundary.index).split(/\r?\n/);
        pending = pending.slice(boundary.index + boundary[0].length);
        let id = '';
        let event = 'message';
        const data = [];
        for (const line of lines) {
          const field = /^(id|event|data): ?(.*)$/.exec(line);
          if (!field) continue;
          if (field[1] === 'id') id = field[2];
          if (field[1] === 'event') event = field[2];
          if (field[1] === 'data') data.push(field[2]);
        }
        if (data.length) yield { id, event, data: data.join('\n') };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
