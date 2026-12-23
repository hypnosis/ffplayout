import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClip, segments } from '../schedule.ts'
import { inRange, scaleToSlider, sliderToScale, ticks, toBlocks } from '../timeline.ts'

const HOUR = 3600
const clip = (start: number, duration: number) =>
    createClip({ source: 'a.mp4', name: 'a', duration, kind: 'clip' }, start)

test('a day of 30-second clips is drawn as one strip and opens into clips when zoomed', () => {
    const day = Array.from({ length: 2880 }, (_, index) => clip(index * 30, 30))
    const list = segments(day)
    const far = toBlocks(list, 88, { nowIndex: -1 })

    assert.deepEqual(
        far.map(({ start, duration, count }) => [start, duration, count]),
        [[0, 86400, 2880]],
    )
    assert.equal(toBlocks(list, 7200, { nowIndex: -1 }).length, 2880)
})

test('a strip breaks at the clip on air and at the selected clip', () => {
    const day = Array.from({ length: 9 }, (_, index) => clip(index * 30, 30))
    const blocks = toBlocks(segments(day, 270), 88, { nowIndex: 3, selected: day[6]!.id })

    assert.deepEqual(
        blocks.map(({ state, count }) => [state, count]),
        [
            ['past', 3],
            ['now', 1],
            ['future', 2],
            ['future', 1],
            ['future', 2],
        ],
    )
})

test('a lone short clip stays a clip', () => {
    const blocks = toBlocks(segments([clip(HOUR, 30)]), 88, { nowIndex: -1 })

    assert.deepEqual(
        blocks.map(({ segment, count }) => [segment.kind, count]),
        [
            ['filler', 1],
            ['clip', 1],
            ['filler', 1],
        ],
    )
})

test('only blocks inside the visible range are drawn', () => {
    const blocks = toBlocks(segments([clip(0, HOUR), clip(HOUR, HOUR)], 3 * HOUR), 88, { nowIndex: -1 })

    assert.equal(inRange(blocks, { from: HOUR, to: 2 * HOUR }).length, 1)
})

test('ticks stand on round clock time and get denser with zoom', () => {
    const range = { from: 0, to: 4 * HOUR }

    assert.deepEqual(ticks(88, range, 0), [0, HOUR, 2 * HOUR, 3 * HOUR])
    assert.deepEqual(ticks(40, range, 0), [0, 2 * HOUR])
    assert.deepEqual(ticks(88, { from: 0, to: 2 * HOUR }, 5.5 * HOUR), [0.5 * HOUR, 1.5 * HOUR])
    assert.equal(ticks(7200, { from: 0, to: HOUR }, 0).length, 60)
})

test('the zoom slider converts there and back', () => {
    assert.equal(Math.round(sliderToScale(scaleToSlider(88))), 88)
    assert.deepEqual([sliderToScale(0), sliderToScale(100)], [40, 7200])
})
