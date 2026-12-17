import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

type Init = { output: (data: { close(): void }) => void; error: (error: Error) => void }
type Behaviour = 'decodes' | 'fails-later' | 'throws'

const globals = globalThis as { AudioDecoder?: unknown }
let loads = 0

// Each case loads its own copy of the module, because the probe result is cached per page.
async function probeWith(behaviour?: Behaviour) {
    if (behaviour) globals.AudioDecoder = fakeDecoder(behaviour)
    const { decodesAacNatively } = await import(`../nativeAac.ts?case=${loads++}`)
    return decodesAacNatively()
}

function fakeDecoder(behaviour: Behaviour) {
    return class {
        state = 'unconfigured'
        #init: Init

        constructor(init: Init) {
            this.#init = init
        }

        configure() {
            if (behaviour === 'throws') throw new TypeError('unsupported codec')
            this.state = 'configured'
        }

        async flush() {
            // Like Chromium builds that report AAC as supported, the failure arrives after configure().
            if (behaviour === 'fails-later') {
                this.state = 'closed'
                this.#init.error(new Error('decoder error'))
                throw new Error('flush aborted')
            }
        }

        close() {
            this.state = 'closed'
        }
    }
}

afterEach(() => {
    delete globals.AudioDecoder
})

test('a browser without WebCodecs falls back to HLS', async () => {
    assert.equal(await probeWith(), false)
})

test('a decoder that configures and flushes keeps the MoQ preview', async () => {
    assert.equal(await probeWith('decodes'), true)
})

test('a decoder that fails after configure falls back to HLS', async () => {
    assert.equal(await probeWith('fails-later'), false)
})

test('a decoder that rejects the AAC config falls back to HLS', async () => {
    assert.equal(await probeWith('throws'), false)
})

test('the probe runs once per page', async () => {
    globals.AudioDecoder = fakeDecoder('decodes')
    const { decodesAacNatively } = await import(`../nativeAac.ts?case=${loads++}`)
    assert.equal(decodesAacNatively(), decodesAacNatively())
})
