import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fillerOnAir, isFrom } from '../filler.ts'
import { createClip } from '../schedule.ts'
import type { BroadcastStatus } from '../types.ts'

const clips = [createClip({ source: 'a.mp4', name: 'a', duration: 600, kind: 'clip' }, 3600)]
const playing = (source: string, extra = {}): BroadcastStatus => ({
    running: true,
    index: 0,
    ingest: false,
    mode: 'playlist',
    elapsed: 5,
    shift: 0,
    media: { source, in: 0, out: 30, duration: 30 },
    ...extra,
})

test('a file outside the schedule is the filler on air', () => {
    assert.equal(fillerOnAir(playing('/data/media/old.mp4'), clips, 100, '/data/media'), 'old.mp4')
    assert.equal(fillerOnAir(playing('/data/media/a.mp4'), clips, 3700, '/data/media'), '')
})

test('a clip left from yesterday, a live input and a stopped channel are not', () => {
    assert.equal(fillerOnAir(playing('b.mp4'), clips, 20, ''), '')
    assert.equal(fillerOnAir(playing('b.mp4', { ingest: true }), clips, 100, ''), '')
    assert.equal(fillerOnAir({ running: false }, clips, 100, ''), '')
})

test('a filler can be a folder', () => {
    assert.ok(isFrom('fill/a.mp4', 'fill'))
    assert.ok(!isFrom('filler.mp4', 'fill'))
    assert.ok(!isFrom('a.mp4', ''))
})
