import assert from 'node:assert/strict'
import { test } from 'node:test'
import { framePlace, nearestFrame } from '../strip.ts'

test('берётся ближайший кадр, а за краями ленты — крайний', () => {
    const times = [0, 5.005333, 10.2]

    assert.deepEqual(
        [-1, 0, 2.4, 2.6, 5.005333, 7.5, 7.7, 99].map((seconds) => nearestFrame(times, seconds)),
        [0, 0, 0, 1, 1, 1, 2, 2],
    )
    assert.equal(nearestFrame([3], 0), 0)
})

test('кадры лежат на картинке по строкам', () => {
    const info = { version: '1', columns: 10, width: 240, height: 136, times: [] }

    assert.deepEqual(framePlace(info, 0), { x: 0, y: 0 })
    assert.deepEqual(framePlace(info, 23), { x: 720, y: 272 })
})
