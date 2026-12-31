import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOwnFiller } from '../gapFiller.ts'
import { fillerOnAir, isFrom } from '../filler.ts'
import type { BroadcastStatus } from '../types.ts'

const playing = (source: string, { is_placeholder = false, ingest = false } = {}): BroadcastStatus => ({
    running: true,
    index: 0,
    ingest,
    mode: 'playlist',
    elapsed: 5,
    shift: 0,
    media: { source, in: 0, out: 30, duration: 30, is_placeholder },
})

test('the filler on air is the one the server marks', () => {
    const marked = { is_placeholder: true }

    assert.equal(fillerOnAir(playing('/data/media/old.mp4', marked), '/data/media'), 'old.mp4')
    assert.equal(fillerOnAir(playing('/data/media/old.mp4'), '/data/media'), '')
    assert.equal(fillerOnAir(playing('b.mp4', { ...marked, ingest: true }), ''), '')
    assert.equal(fillerOnAir({ running: false }, ''), '')
})

test('a filler can be a folder', () => {
    assert.ok(isFrom('fill/a.mp4', 'fill'))
    assert.ok(!isFrom('filler.mp4', 'fill'))
    assert.ok(!isFrom('a.mp4', ''))
})

test('a common filler with a role in the schedule is not an own one', () => {
    const media = { source: 'ny.mp4', in: 0, out: 30, duration: 30, role: 'filler' as const }

    assert.ok(isOwnFiller(media))
    assert.ok(!isOwnFiller({ ...media, is_placeholder: true }))
})
