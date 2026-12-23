import assert from 'node:assert/strict'
import test from 'node:test'

import { channelToKeep, guardChannel } from '../channelGuard.ts'

test('роутер спрашивает пульт, только если тот уже загружен', async () => {
    assert.equal(await channelToKeep(2, true), null)
    guardChannel(async (next, visible) => (visible && next !== 1 ? 1 : null))
    assert.equal(await channelToKeep(2, true), 1)
    assert.equal(await channelToKeep(1, true), null)
})
