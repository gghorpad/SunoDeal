/**
 * @fileoverview AudioWorkletProcessor for real-time microphone capture and
 * downsampling to 16kHz 16-bit signed little-endian PCM (mono) for Gemini Live.
 *
 * Runs on the browser's high-priority audio rendering thread (off the main UI
 * thread) to prevent audio dropouts during WebSocket/DOM activity.
 *
 * Pipeline contract:
 * - Input:  Browser native `sampleRate` (typically 48kHz), Float32 [-1.0, 1.0].
 * - Output: 16kHz, Int16 PCM (`ArrayBuffer`), transferred zero-copy to `app.js`
 *           and streamed as `audio/pcm;rate=16000`.
 */

class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    /** @type {number} Target sample rate required by Gemini Live audio input. */
    this.targetRate = 16000;
  }

  /**
   * Processes each 128-frame audio quantum from the microphone input.
   *
   * @param {Float32Array[][]} inputs - Web Audio input channels (`inputs[0][0]` = mono channel 0).
   * @returns {boolean} Always `true` to keep the processor alive.
   */
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;

    // Nearest-neighbor decimation from browser native `sampleRate` (global in AudioWorkletScope) to 16kHz
    const ratio = sampleRate / this.targetRate;
    const newLength = Math.floor(input.length / ratio);
    const pcm16 = new Int16Array(newLength);

    for (let i = 0; i < newLength; i++) {
      // Clamp Float32 sample to [-1, 1] and scale to signed 16-bit integer range
      const sample = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
      pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }

    // Transfer ownership of the underlying ArrayBuffer (zero-copy) to the main thread
    this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    return true;
  }
}

registerProcessor("pcm-processor", PCMProcessor);