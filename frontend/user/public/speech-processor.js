class SpeechProcessor extends AudioWorkletProcessor {
  chunk = new Float32Array(1024);
  offset = 0;

  process([input]) {
    const channel = input?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      this.chunk[this.offset++] = sample;
      if (this.offset === this.chunk.length) {
        this.port.postMessage(this.chunk, [this.chunk.buffer]);
        this.chunk = new Float32Array(1024);
        this.offset = 0;
      }
    }
    // The output stays silent while the graph pulls microphone samples.
    return true;
  }
}

registerProcessor('speech-capture', SpeechProcessor);
