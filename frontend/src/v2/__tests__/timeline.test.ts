import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClip, segments } from '../schedule.ts'
import {
    daysInView,
    inRange,
    markerTime,
    pointToX,
    type Ribbon,
    scaleToSlider,
    shiftPoint,
    sliderToScale,
    ticks,
    toBlocks,
    wheelZoom,
    xToPoint,
} from '../timeline.ts'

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
    const blocks = toBlocks(segments(day, 270), 88, { nowIndex: 3, selected: [day[6]!.id] })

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

const ribbon: Ribbon = { first: '2026-12-30', count: 4, dayLength: 20 * HOUR, pixels: 0.05 }

test('a place on the ribbon converts to pixels and back across a month and a year', () => {
    const point = { date: '2027-01-01', seconds: 3 * HOUR }

    assert.equal(pointToX(point, ribbon), (2 * 20 + 3) * HOUR * 0.05)
    assert.deepEqual(xToPoint(pointToX(point, ribbon), ribbon), point)
    assert.equal(pointToX({ date: '2026-12-29', seconds: 0 }, ribbon), -20 * HOUR * 0.05)
})

test('the day border belongs to the next day, and the ribbon has ends', () => {
    const width = 20 * HOUR * 0.05

    assert.deepEqual(xToPoint(width, ribbon), { date: '2026-12-31', seconds: 0 })
    assert.equal(xToPoint(width - 1, ribbon).date, '2026-12-30')
    assert.deepEqual(xToPoint(-50, ribbon), { date: '2026-12-30', seconds: 0 })
    assert.deepEqual(xToPoint(99 * width, ribbon), { date: '2027-01-02', seconds: 20 * HOUR })
})

test('zoom keeps the day and the second under the same place', () => {
    const point = { date: '2026-12-31', seconds: HOUR }

    for (const pixels of [0.01, 0.0244, 2]) {
        const back = xToPoint(pointToX(point, { ...ribbon, pixels }), { ...ribbon, pixels })

        assert.equal(back.date, point.date)
        assert.ok(Math.abs(back.seconds - HOUR) < 0.001)
    }
})

test('only the days on screen are taken, with neighbours on request', () => {
    const width = 20 * HOUR * 0.05

    assert.deepEqual(daysInView(width + 5, width + 50, ribbon), ['2026-12-31'])
    assert.deepEqual(daysInView(width - 5, width + 5, ribbon), ['2026-12-30', '2026-12-31'])
    assert.deepEqual(daysInView(5, 50, ribbon, 1), ['2026-12-30', '2026-12-31'])
    assert.deepEqual(daysInView(0, 50, { ...ribbon, count: 0 }, 1), [])
})

test('the marker takes even time on a small scale and a second on a large one', () => {
    const at = (wanted: number, pixels: number) => markerTime(wanted, [], pixels, 24 * HOUR)

    assert.equal(at(HOUR + 44, 0.0244), HOUR + 60)
    assert.equal(at(HOUR + 44.4, 2), HOUR + 44)
    assert.equal(at(24 * HOUR - 1, 0.0244), 24 * HOUR - 60)
})

test('the marker sticks to the edge of a clip next to it', () => {
    const day = [createClip({ source: 'a.mp4', name: 'a', duration: 95, kind: 'clip' }, HOUR)]

    assert.equal(markerTime(HOUR + 100, day, 1, 24 * HOUR), HOUR + 95)
    assert.equal(markerTime(HOUR + 50, day, 1, 24 * HOUR), HOUR + 50)
})

test('the marker steps over midnight', () => {
    const point = { date: '2026-12-31', seconds: 19 * HOUR + 3570 }

    assert.deepEqual(shiftPoint(point, 60, 20 * HOUR), { date: '2027-01-01', seconds: 30 })
    assert.deepEqual(shiftPoint({ date: '2027-01-01', seconds: 30 }, -60, 20 * HOUR), point)
})

test('сведение пальцев и колесо с Ctrl меняют масштаб плавно', () => {
    const zoom = (deltaY: number, deltaMode = 0) => wheelZoom({ deltaY, deltaMode })

    assert.ok(zoom(-4) > 1 && zoom(4) < 1)
    assert.ok(Math.abs(zoom(-4) * zoom(4) - 1) < 1e-9)
    // Щелчок колеса — один шаг, сколько бы пикселей или строк он ни дал.
    assert.equal(zoom(120), zoom(100))
    assert.equal(zoom(3, 1), zoom(100))
})
