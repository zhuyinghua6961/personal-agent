package com.personalagent.feature.composer

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean

enum class SpeechPhase {
    IDLE,
    RECORDING,
    TRANSCRIBING,
}

data class SpeechUiState(
    val phase: SpeechPhase = SpeechPhase.IDLE,
    val elapsedSeconds: Int = 0,
    val statusMessage: String? = null,
    val isError: Boolean = false,
)

/**
 * Native 16kHz mono 16-bit PCM AudioRecord capture with a hard 120s cap.
 * Caller must verify RECORD_AUDIO permission before calling [start].
 */
class SpeechRecorder {
    private val recording = AtomicBoolean(false)
    private var captureJob: Job? = null
    private var audioRecord: AudioRecord? = null
    private var bufferStream: ByteArrayOutputStream? = null

    @SuppressLint("MissingPermission")
    fun start(
        scope: CoroutineScope,
        onElapsedSeconds: (Int) -> Unit,
        onLimitReached: () -> Unit,
        onInterrupted: (String) -> Unit,
    ): Boolean {
        if (!recording.compareAndSet(false, true)) return false

        val minBuf = AudioRecord.getMinBufferSize(
            WavEncoder.SAMPLE_RATE_HZ,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) {
            recording.set(false)
            onInterrupted("麦克风不可用。请检查设备后重试。")
            return false
        }

        val bufferSize = maxOf(minBuf * 2, 4096)
        val record = createAudioRecord(bufferSize)
        if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
            runCatching { record?.release() }
            recording.set(false)
            onInterrupted("麦克风不可用。请检查设备后重试。")
            return false
        }

        val pcmOut = ByteArrayOutputStream(WavEncoder.BYTES_PER_SECOND * 10)
        audioRecord = record
        bufferStream = pcmOut

        val startedOk = runCatching { record.startRecording() }.isSuccess
        if (!startedOk) {
            releaseResources()
            recording.set(false)
            onInterrupted("无法启动录音，请检查麦克风权限后重试。")
            return false
        }

        val startTimeMs = System.currentTimeMillis()
        captureJob = scope.launch(Dispatchers.IO) {
            val chunk = ByteArray(bufferSize)
            var lastReportedSecond = -1
            try {
                while (isActive && recording.get()) {
                    val read = record.read(chunk, 0, chunk.size)
                    if (read > 0) {
                        val remaining = WavEncoder.MAX_PCM_BYTES - pcmOut.size()
                        if (remaining <= 0) {
                            recording.set(false)
                            onElapsedSeconds(WavEncoder.MAX_SPEECH_SECONDS)
                            onLimitReached()
                            break
                        }
                        val toWrite = minOf(read, remaining)
                        synchronized(pcmOut) {
                            pcmOut.write(chunk, 0, toWrite)
                        }
                        val elapsed = ((System.currentTimeMillis() - startTimeMs) / 1000L)
                            .toInt()
                            .coerceIn(0, WavEncoder.MAX_SPEECH_SECONDS)
                        if (elapsed != lastReportedSecond) {
                            lastReportedSecond = elapsed
                            onElapsedSeconds(elapsed)
                        }
                        if (pcmOut.size() >= WavEncoder.MAX_PCM_BYTES || elapsed >= WavEncoder.MAX_SPEECH_SECONDS) {
                            recording.set(false)
                            onLimitReached()
                            break
                        }
                    } else if (read < 0 && recording.get()) {
                        recording.set(false)
                        onInterrupted("录音已中断。请检查麦克风后重试。")
                        break
                    }
                }
            } finally {
                stopAudioRecordSafely(record)
            }
        }
        return true
    }

    suspend fun finishAndEncodeWav(): ByteArray? {
        recording.set(false)
        val job = captureJob
        captureJob = null
        val record = audioRecord
        stopAudioRecordSafely(record)
        job?.join()
        val pcmBytes = bufferStream?.let { stream ->
            synchronized(stream) { stream.toByteArray() }
        }
        releaseResources()
        if (pcmBytes == null || pcmBytes.isEmpty()) return null
        return WavEncoder.encodePcm16Mono(pcmBytes)
    }

    fun cancel() {
        recording.set(false)
        captureJob?.cancel()
        captureJob = null
        releaseResources()
    }

    @SuppressLint("MissingPermission")
    private fun createAudioRecord(bufferSize: Int): AudioRecord? {
        val sources = listOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC,
        )
        for (source in sources) {
            val candidate = runCatching {
                AudioRecord(
                    source,
                    WavEncoder.SAMPLE_RATE_HZ,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize,
                )
            }.getOrNull()
            if (candidate != null && candidate.state == AudioRecord.STATE_INITIALIZED) {
                return candidate
            }
            runCatching { candidate?.release() }
        }
        return null
    }

    private fun stopAudioRecordSafely(record: AudioRecord?) {
        if (record == null) return
        runCatching {
            if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                record.stop()
            }
        }
    }

    private fun releaseResources() {
        val record = audioRecord
        audioRecord = null
        stopAudioRecordSafely(record)
        runCatching { record?.release() }
        bufferStream = null
    }
}
