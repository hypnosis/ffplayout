/**
 * Whether WebCodecs in this browser really decodes AAC, which the MoQ preview needs.
 *
 * Some Chromium builds (Yandex Browser) answer `isConfigSupported()` with true for AAC
 * and then fail in `configure()`, so only a real decoder tells the truth.
 */

const AAC_PROBE: AudioDecoderConfig = { codec: 'mp4a.40.2', sampleRate: 48_000, numberOfChannels: 2 }

let probe: Promise<boolean> | undefined

export function decodesAacNatively(): Promise<boolean> {
    probe ??= globalThis.AudioDecoder ? probeDecoder() : Promise.resolve(false)
    return probe
}

// A configure() failure arrives asynchronously; flush() settles after it.
async function probeDecoder(): Promise<boolean> {
    let failed = false
    const decoder = new AudioDecoder({ output: (data) => data.close(), error: () => (failed = true) })
    try {
        decoder.configure(AAC_PROBE)
        await decoder.flush()
    } catch {
        failed = true
    } finally {
        if (decoder.state !== 'closed') decoder.close()
    }
    return !failed
}
