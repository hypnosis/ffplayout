import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fillerOnAir } from '../filler.ts'
import {
    cardPath,
    cardTime,
    createFiller,
    fillerItems,
    followGaps,
    shortestLoop,
    splitByRepeats,
} from '../gapFiller.ts'
import {
    clipsToProgram,
    createClip,
    forgetInHistory,
    gapsOf,
    neighboursAt,
    onAirNow,
    programToClips,
    programToFillers,
    renameFillers,
    segments,
} from '../schedule.ts'
import type { Clip, ClipSource, GapFiller } from '../types.ts'

const HOUR = 3600
const DAY = 24 * HOUR
const file = (source: string, duration = 29): ClipSource => ({ source, name: source, duration, kind: 'clip' })
const clip = (name: string, start: number, duration = HOUR) => createClip(file(`${name}.mp4`, duration), start)
const crane = (start: number, end: number) => createFiller(file('crane.mp4'), { start, end })
const total = (items: { in: number; out: number }[]) => items.reduce((sum, item) => sum + item.out - item.in, 0)
const places = (fillers: GapFiller[]) => fillers.map(({ source, start, end }) => [source, start, end])
const follow = (fillers: GapFiller[], clips: Clip[]) => places(followGaps(fillers, gapsOf(clips)))

test('a filler is written as repeats no longer than the file and fills the gap exactly', () => {
    for (const length of [2, 29, 30, 60, 87.5, 1000.123, DAY]) {
        const items = fillerItems(crane(0, length))

        assert.ok(Math.abs(total(items) - length) < 0.001, `${length}`)
        assert.ok(items.every((item) => item.out <= 29 && item.duration === 29 && item.title === 'Заставка'))
        assert.ok(items.length === 1 || items.every((item) => item.out >= 1), `${length}`)
    }
    const image = fillerItems(createFiller(file('a.jpg', 0), { start: 0, end: 70 }))

    assert.ok(image.every((item) => item.out === item.duration))
    assert.equal(total(image), 70)
})

test('a saved day with own fillers is read back the same', () => {
    const clips = [clip('a', HOUR), clip('b', 3 * HOUR)]
    const program = clipsToProgram(clips, [crane(2 * HOUR, 3 * HOUR), crane(4 * HOUR, DAY)])
    const read = programToClips(program)
    const fillers = programToFillers(program, '', read)

    assert.deepEqual(
        read.map(({ source, start }) => [source, start]),
        [
            ['a.mp4', HOUR],
            ['b.mp4', 3 * HOUR],
        ],
    )
    assert.deepEqual(places(fillers), [
        ['crane.mp4', 2 * HOUR, 3 * HOUR],
        ['crane.mp4', 4 * HOUR, DAY],
    ])
    assert.deepEqual(clipsToProgram(read, fillers), program)
    assert.equal(total(program), DAY)
})

test('a filler stretches with its gap when a neighbour moves', () => {
    const own = [crane(2 * HOUR, 5 * HOUR)]

    assert.deepEqual(follow(own, [clip('a', HOUR), clip('b', 6 * HOUR)]), [['crane.mp4', 2 * HOUR, 6 * HOUR]])
    assert.deepEqual(follow(own, [clip('a', 2 * HOUR), clip('b', 5 * HOUR)]), [['crane.mp4', 3 * HOUR, 5 * HOUR]])
})

test('a clip dropped into the gap leaves the filler before it', () => {
    const clips = [clip('a', HOUR), clip('new', 3 * HOUR), clip('b', 5 * HOUR)]

    assert.deepEqual(follow([crane(2 * HOUR, 5 * HOUR)], clips), [['crane.mp4', 2 * HOUR, 3 * HOUR]])
})

test('a filler goes away with its gap and never jumps to another one', () => {
    const own = [crane(2 * HOUR, 5 * HOUR)]

    assert.deepEqual(follow(own, [clip('a', HOUR), clip('b', 2 * HOUR), clip('c', 9 * HOUR)]), [])
})

test('when gaps merge, the only own filler stays', () => {
    assert.deepEqual(follow([crane(2 * HOUR, 5 * HOUR)], [clip('b', 5 * HOUR)]), [['crane.mp4', 0, 5 * HOUR]])
})

test('an own filler has its file and name on the timeline, the common one has not', () => {
    const list = segments([clip('a', HOUR)], 3 * HOUR, [crane(0, HOUR)])

    assert.deepEqual(
        list.map(({ kind, source, own }) => [kind, source, own]),
        [
            ['filler', 'crane.mp4', true],
            ['clip', 'a.mp4', undefined],
            ['filler', '', undefined],
        ],
    )
})

const status = (source: string, title?: string) => ({
    running: true as const,
    index: 0,
    ingest: false,
    mode: 'playlist',
    elapsed: 5,
    shift: 0,
    media: { source, title, in: 0, out: 29, duration: 29 },
})

test('an own filler on air is a filler counted to the next clip, even when it is late', () => {
    const context = { clips: [clip('a', HOUR)], fillers: [crane(0, HOUR)], filler: 'ny.mp4', root: '', since: 0 }
    const now = onAirNow(status('crane.mp4', 'Заставка'), { ...context, position: HOUR - 100 })
    const late = onAirNow(status('crane.mp4', 'Заставка'), { ...context, position: HOUR + 5 })

    assert.deepEqual([now.kind, now.name, now.remaining], ['filler', 'Заставка «crane.mp4»', 100])
    assert.deepEqual([late.kind, late.name, late.remaining], ['filler', 'Заставка «crane»', null])
    assert.equal(fillerOnAir(status('crane.mp4', 'Заставка'), context.clips, 1000, ''), '')
})

test('the same file as a filler and as the next clip is told apart', () => {
    const context = { clips: [clip('crane', HOUR)], fillers: [crane(0, HOUR)], filler: 'ny.mp4', root: '', since: 0 }

    assert.equal(onAirNow(status('crane.mp4', 'Заставка'), { ...context, position: HOUR + 5 }).kind, 'filler')
    assert.equal(onAirNow(status('crane.mp4'), { ...context, position: HOUR + 5 }).kind, 'clip')
})

test('undo keeps steps that changed only a filler and forgets a deleted file', () => {
    const clips = [clip('a', HOUR)]
    const history = [{ date: 'd', clips, fillers: [crane(0, HOUR)] }]
    const now = () => ({ clips, fillers: [] })

    assert.equal(forgetInHistory(history, 'other.mp4', now).length, 1)
    assert.equal(forgetInHistory(history, 'crane.mp4', now).length, 0)
})

test('a renamed file is renamed in fillers too', () => {
    const [filler] = renameFillers([crane(0, 29)], 'crane.mp4', 'birds/crane.mp4')

    assert.equal(fillerItems(filler!)[0]!.source, 'birds/crane.mp4')
})

test('a start card remembers its time and differs for another look', () => {
    assert.equal(cardTime(cardPath('22:05', 'ny.mp4')), '22:05')
    assert.notEqual(cardPath('22:05', 'ny.mp4'), cardPath('22:05', 'crane.mp4'))
    assert.equal(cardTime('start-2205-a.jpg'), '')
})

test('a day never gets more repeats than the server can save', () => {
    const whole = { start: 0, end: DAY }
    const short = createFiller(file('ten.mp4', 10), { start: 0, end: 20 * HOUR })
    const image = createFiller(file('a.jpg', 0), { start: 20 * HOUR, end: DAY })

    assert.ok(shortestLoop(whole, []) <= 29)
    assert.equal(shortestLoop({ start: 0, end: HOUR }, []), 5)
    assert.equal(shortestLoop({ start: 0, end: HOUR }, [short]), Infinity)
    assert.deepEqual(splitByRepeats([short, image]), { kept: [image], extra: [short] })
    assert.equal(splitByRepeats([crane(0, DAY)]).extra.length, 0)
})

test('an own filler is switched like a clip, also at both ends of the day', () => {
    const clips = [clip('a', HOUR)]
    const at = (fillers: GapFiller[], position: number) => neighboursAt(segments(clips, 3 * HOUR, fillers), position)

    assert.deepEqual(at([crane(0, HOUR)], 10), { back: false, next: true })
    assert.deepEqual(at([crane(0, HOUR)], HOUR + 10), { back: true, next: false })
    assert.deepEqual(at([crane(2 * HOUR, 3 * HOUR)], HOUR + 10), { back: true, next: true })
    assert.deepEqual(at([crane(2 * HOUR, 3 * HOUR)], 2 * HOUR + 10), { back: true, next: false })
})
