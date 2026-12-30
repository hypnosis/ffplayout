import assert from 'node:assert/strict'
import test from 'node:test'

import { isFinishedEarlier, sendWithRetry } from '../uploadRetry.ts'

function script(steps: (number | Error)[]) {
    let calls = 0
    const send = async () => {
        const step = steps[Math.min(calls++, steps.length - 1)]!
        if (step instanceof Error) throw step
        return new Response(null, { status: step })
    }
    return { send, calls: () => calls }
}

const options = { isLoggedIn: () => true, wait: async () => undefined }

test('repeats a chunk after a network drop and a rate limit', async () => {
    const { send, calls } = script([new TypeError('Failed to fetch'), 429, 200])
    const { response, interrupted } = await sendWithRetry(send, options)

    assert.equal(response.status, 200)
    assert.equal(interrupted, true)
    assert.equal(calls(), 3)
})

test('a rate limit alone does not count as a lost answer', async () => {
    const { send } = script([429, 409])
    const { response, interrupted } = await sendWithRetry(send, options)

    assert.equal(response.status, 409)
    assert.equal(interrupted, false)
})

test('does not repeat final refusals and foreign errors', async () => {
    for (const status of [400, 403, 409, 507]) {
        const { send, calls } = script([status])
        assert.equal((await sendWithRetry(send, options)).response.status, status)
        assert.equal(calls(), 1)
    }

    const cancelled = script([new Error('cancelled')])
    await assert.rejects(sendWithRetry(cancelled.send, options), /cancelled/)
    assert.equal(cancelled.calls(), 1)
})

test('repeats 401 only while the session is alive', async () => {
    const alive = script([401, 200])
    assert.equal((await sendWithRetry(alive.send, options)).response.status, 200)

    const ended = script([401, 200])
    const { response } = await sendWithRetry(ended.send, { ...options, isLoggedIn: () => false })
    assert.equal(response.status, 401)
})

test('gives up after the last pause and when the upload was stopped', async () => {
    const down = script([new TypeError('Failed to fetch')])
    await assert.rejects(sendWithRetry(down.send, options), TypeError)
    assert.equal(down.calls(), 7)

    const stopped = script([503])
    await sendWithRetry(stopped.send, { ...options, isStopped: () => true })
    assert.equal(stopped.calls(), 1)
})

test('only an existing file after a lost answer counts as finished', () => {
    const exists = "File '/media/a.mp4' already exists"

    assert.equal(isFinishedEarlier(true, 409, exists), true)
    assert.equal(isFinishedEarlier(false, 409, exists), false)
    assert.equal(isFinishedEarlier(true, 409, 'No space left on device (os error 28)'), false)
    assert.equal(isFinishedEarlier(true, 409, 'An incompatible incomplete upload already exists'), false)
})

test('a cancelled upload leaves the pause at once', async () => {
    const abort = new AbortController()
    const { send, calls } = script([503])
    const sending = sendWithRetry(send, { isLoggedIn: () => true, signal: abort.signal })

    setTimeout(() => abort.abort(), 10)
    await assert.rejects(sending, { name: 'AbortError' })
    assert.equal(calls(), 1)
})
