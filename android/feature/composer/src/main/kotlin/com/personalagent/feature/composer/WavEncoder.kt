package com.personalagent.feature.composer

import java.nio.ByteBuffer
import java.nio.ByteOrder

object WavEncoder {
    const val SAMPLE_RATE_HZ = 16_000
    const val CHANNELS = 1
    const val BITS_PER_SAMPLE = 16
    const val BYTES_PER_SECOND = SAMPLE_RATE_HZ * CHANNELS * (BITS_PER_SAMPLE / 8)
    const val MAX_SPEECH_SECONDS = 120
    const val MAX_PCM_BYTES = BYTES_PER_SECOND * MAX_SPEECH_SECONDS

    /**
     * Wraps 16kHz mono 16-bit little-endian PCM bytes in a canonical 44-byte RIFF/WAVE header,
     * matching frontend/user/src/useSpeechInput.ts.
     */
    fun encodePcm16Mono(pcmBytes: ByteArray): ByteArray {
        val dataSize = pcmBytes.size
        val out = ByteArray(44 + dataSize)
        val buf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)

        buf.put('R'.code.toByte())
        buf.put('I'.code.toByte())
        buf.put('F'.code.toByte())
        buf.put('F'.code.toByte())
        buf.putInt(36 + dataSize)

        buf.put('W'.code.toByte())
        buf.put('A'.code.toByte())
        buf.put('V'.code.toByte())
        buf.put('E'.code.toByte())

        buf.put('f'.code.toByte())
        buf.put('m'.code.toByte())
        buf.put('t'.code.toByte())
        buf.put(' '.code.toByte())
        buf.putInt(16) // PCM fmt chunk size
        buf.putShort(1) // AudioFormat = PCM
        buf.putShort(CHANNELS.toShort())
        buf.putInt(SAMPLE_RATE_HZ)
        buf.putInt(BYTES_PER_SECOND)
        buf.putShort((CHANNELS * (BITS_PER_SAMPLE / 8)).toShort()) // BlockAlign = 2
        buf.putShort(BITS_PER_SAMPLE.toShort())

        buf.put('d'.code.toByte())
        buf.put('a'.code.toByte())
        buf.put('t'.code.toByte())
        buf.put('a'.code.toByte())
        buf.putInt(dataSize)
        buf.put(pcmBytes)

        return out
    }
}
