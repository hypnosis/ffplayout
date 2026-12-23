import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    canRevert,
    clipsToProgram,
    createClip,
    earliestStart,
    findSlot,
    forgetInHistory,
    gapsOf,
    isInside,
    isLocked,
    isReservation,
    liveLength,
    onAirNow,
    programToClips,
    renameSources,
    resizeLive,
    segments,
    snapEdge,
    snapStart,
    trimClip,
} from '../schedule.ts'
import { followGaps } from '../gapFiller.ts'
import type { Clip, OnAirStatus } from '../types.ts'

const HOUR = 3600
const media = (name: string, duration: number) => ({ source: `${name}.mp4`, name, duration, kind: 'clip' as const })
const clip = (name: string, start: number, duration = HOUR) => createClip(media(name, duration), start)
const live = (start: number, duration = HOUR) =>
    createClip({ source: '', name: 'Прямой эфир', duration, kind: 'live' }, start)

test('empty items become gaps and never reach the clip list', () => {
    const clips = programToClips(
        [
            { source: '', in: 0, out: 600, duration: 600 },
            { source: '/data/media/Спина/шея.mp4', in: 0, out: 1800, duration: 1800 },
            { source: 'rtmp://host/live/a', in: 0, out: 900, duration: 900 },
        ],
        '/data/media',
    )

    assert.deepEqual(
        clips.map(({ kind, name, source, start, duration }) => ({ kind, name, source, start, duration })),
        [
            { kind: 'clip', name: 'шея', source: 'Спина/шея.mp4', start: 600, duration: 1800 },
            { kind: 'live', name: 'Прямой эфир', source: 'rtmp://host/live/a', start: 2400, duration: 900 },
        ],
    )
})

test('a saved day keeps trims, unknown fields and original paths', () => {
    const program = [
        { source: '', in: 0, out: 100.5, duration: 100.5 },
        {
            source: '/data/media/a.mp4',
            in: 12.25,
            out: 60.75,
            duration: 90,
            title: 'Название',
            audio: 'a.wav',
            custom_filter: 'hue=s=0',
            graphics: { logo: false },
        },
        { source: 'b.mp4', in: 0, out: 30, duration: 30, ad: true },
    ]

    assert.deepEqual(clipsToProgram(programToClips(program, '/data/media')), program)
})

test('a gap is written as an empty item and the day tail is left to the server', () => {
    assert.deepEqual(clipsToProgram([clip('b', 2 * HOUR), clip('a', 0)]), [
        { source: 'a.mp4', in: 0, out: HOUR, duration: HOUR },
        { source: '', in: 0, out: HOUR, duration: HOUR },
        { source: 'b.mp4', in: 0, out: HOUR, duration: HOUR },
    ])
    assert.deepEqual(clipsToProgram([]), [])
})

test('fractional durations do not create microscopic gaps', () => {
    const program = Array.from({ length: 50 }, () => ({ source: 'a.mp4', in: 0, out: 10.123, duration: 10.123 }))

    assert.equal(clipsToProgram(programToClips(program)).length, 50)
})

test('the day is shown together with filler between clips and in the tail', () => {
    const day = segments([clip('a', HOUR)], 3 * HOUR)

    assert.deepEqual(
        day.map(({ kind, start, duration }) => [kind, start, duration]),
        [
            ['filler', 0, HOUR],
            ['clip', HOUR, HOUR],
            ['filler', 2 * HOUR, HOUR],
        ],
    )
    assert.equal(segments([], HOUR).length, 1)
})

test('the nearest free slot never overlaps clips, the past or the end of day', () => {
    const clips = [clip('a', 10 * HOUR), clip('b', 12 * HOUR)]

    assert.equal(findSlot(9.3 * HOUR, HOUR, clips, { from: 0 }), 9 * HOUR)
    assert.equal(findSlot(10.8 * HOUR, HOUR, clips, { from: 0 }), 11 * HOUR)
    assert.equal(findSlot(2 * HOUR, HOUR, clips, { from: 5 * HOUR }), 5 * HOUR)
    assert.equal(findSlot(24 * HOUR, HOUR, clips, { from: 0 }), 23 * HOUR)
    assert.equal(findSlot(0, 12 * HOUR, clips, { from: 11 * HOUR }), null)
    assert.equal(findSlot(10 * HOUR, HOUR, clips, { from: 0, ignoreId: clips[0]!.id }), 10 * HOUR)
})

test('a dragged clip sticks to a neighbour or to five minutes', () => {
    const clips = [clip('a', 10 * HOUR, 1234)]

    assert.equal(snapStart(10 * HOUR + 1200, 600, clips, 60), 10 * HOUR + 1234)
    assert.equal(snapStart(10 * HOUR - 630, 600, clips, 60), 10 * HOUR - 600)
    assert.equal(snapStart(5 * HOUR + 160, 600, clips, 60), 5 * HOUR + 300)
    assert.equal(snapStart(-500, 600, clips, 60), 0)
})

test('the past and the clip on air cannot be edited', () => {
    const clips = [clip('a', HOUR)]

    assert.equal(earliestStart(clips, 1.5 * HOUR, true), 2 * HOUR)
    assert.equal(earliestStart(clips, 1.5 * HOUR, false), 1.5 * HOUR)
    assert.equal(earliestStart(clips, 61, true), 120)
    assert.equal(isLocked(clips[0]!, HOUR, true), true)
    assert.equal(isLocked(clips[0]!, 1.5 * HOUR, false), false)
    assert.equal(isLocked(clips[0]!, 2 * HOUR, false), true)
})

test('undo never changes what was on air and never puts a clip where it is too late', () => {
    const played = clip('a', 0)
    const later = clip('b', 3 * HOUR)
    const edge = { position: 2 * HOUR, from: 2 * HOUR + 60 }

    assert.equal(canRevert([played, later], [played], edge), true)
    assert.equal(canRevert([played, later], [later], edge), false)
    assert.equal(canRevert([played], [played, clip('b', HOUR)], edge), false)
    assert.equal(canRevert([played], [played, clip('b', 2 * HOUR + 30)], edge), false)
    // Только что поставленный ролик, до которого осталось меньше минуты, ещё можно убрать.
    assert.equal(canRevert([played, clip('b', 2 * HOUR + 30)], [played], edge), true)
})

test('a deleted file never comes back through undo', () => {
    const kept = clip('a', HOUR)
    const gone = createClip({ source: 'Спина/b.mp4', name: 'b', duration: 60, kind: 'clip' }, 5 * HOUR)
    const played = createClip({ source: 'Спина/c.mp4', name: 'c', duration: 60, kind: 'clip' }, 0)
    const history = [
        { date: 'd', clips: [played], fillers: [] },
        { date: 'd', clips: [played, gone], fillers: [] },
        { date: 'd', clips: [played, gone, kept], fillers: [] },
        { date: 'e', clips: [gone], fillers: [] },
    ]
    const days: Record<string, Clip[]> = { d: [played, kept], e: [] }
    const cleaned = forgetInHistory(history, 'Спина', (date) => ({ clips: days[date]!, fillers: [] }))

    // Убирание b больше отменять нечего, добавление a — можно.
    assert.deepEqual(cleaned, [{ date: 'd', clips: [played], fillers: [] }])
})

test('renaming a folder updates only the clips inside it', () => {
    const inside = createClip({ source: 'Спина/a.mp4', name: 'a', duration: 5, kind: 'clip' }, 0)
    const similar = createClip({ source: 'Спина 2/b.mp4', name: 'b', duration: 5, kind: 'clip' }, 5)
    const renamed = renameSources([inside, similar], 'Спина', 'Архив/Спина')

    assert.deepEqual(
        renamed.map((item) => item.raw.source),
        ['Архив/Спина/a.mp4', 'Спина 2/b.mp4'],
    )
})

test('a live broadcast is saved as an empty item with a title and read back', () => {
    const program = clipsToProgram([live(HOUR, 600), clip('a', 2 * HOUR)])

    assert.deepEqual(program.slice(0, 2), [
        { source: '', in: 0, out: HOUR, duration: HOUR },
        { source: '', in: 0, out: 600, duration: 600, title: 'Прямой эфир' },
    ])
    const [first, second] = programToClips(program)

    assert.deepEqual([first!.kind, first!.start, first!.duration, isReservation(first!)], ['live', HOUR, 600, true])
    assert.equal(second!.start, 2 * HOUR)
    assert.deepEqual(clipsToProgram(programToClips(program)), program)
})

test('an untitled or otherwise titled empty item stays a gap', () => {
    const gap = { source: '', in: 0, out: 60, duration: 60 }

    assert.deepEqual(programToClips([gap, { ...gap, title: null }, { ...gap, title: 'Пауза' }]), [])
})

test('a live clip with an address from the old interface keeps it', () => {
    const [old] = programToClips([{ source: 'srt://host:9000', in: 0, out: 600, duration: 600 }])

    assert.deepEqual([old!.kind, isReservation(old!)], ['live', false])
    assert.deepEqual(clipsToProgram([resizeLive(old!, 900)]), [
        { source: 'srt://host:9000', in: 0, out: 900, duration: 900 },
    ])
})

test('a live broadcast grows only up to the next clip or the end of day', () => {
    const slot = live(HOUR, 600)

    assert.equal(liveLength(slot, 9 * HOUR, [slot, clip('a', 3 * HOUR)]), 2 * HOUR)
    assert.equal(liveLength(slot, 1, [slot]), 300)
    assert.equal(liveLength(slot, 99 * HOUR, [slot]), 23 * HOUR)
})

test('a media path never matches a live reservation', () => {
    assert.deepEqual(renameSources([live(0)], 'a', 'b')[0]!.source, '')
    assert.equal(isInside(live(0).source, 'a'), false)
})

test('a new clip waits for the running filler loop, otherwise it would lose its beginning', () => {
    assert.equal(earliestStart([], 50, true, 30), 120)
    assert.equal(earliestStart([], 20, true, 30), 60)
    // Бронь идёт, играет заставка: место есть сразу после брони.
    assert.equal(earliestStart([live(0, 600)], 100, true, 30), 600)
    assert.equal(earliestStart([live(0, 600)], 590, true, 30), 660)
})

test('snapping gets finer with zoom', () => {
    assert.equal(snapStart(1234, 30, [], 400), 1200)
    assert.equal(snapStart(1234, 30, [], 10), 1260)
    assert.equal(snapStart(1234, 30, [], 4), 1230)
})

const status = (source: string, elapsed: number, patch: Partial<OnAirStatus> = {}): OnAirStatus => ({
    index: 0,
    ingest: false,
    mode: 'playlist',
    elapsed,
    shift: 0,
    media: { source, in: 0, out: 30, duration: 30 },
    ...patch,
})
const context = { clips: [clip('a', HOUR)], filler: 'filler/ny.mp4', root: '/data/media' }

test('remaining time of the filler runs to the next clip, not to the end of its loop', () => {
    const now = onAirNow(status('/data/media/filler/ny.mp4', 12), { ...context, position: HOUR - 100 })

    assert.deepEqual([now.kind, now.elapsed, now.remaining], ['filler', HOUR - 100, 100])
})

test('a clip joined in the middle shows its real place in the slot', () => {
    const now = onAirNow(
        status('/data/media/a.mp4', 5, { media: { source: '/data/media/a.mp4', in: 1800, out: HOUR, duration: HOUR } }),
        { ...context, position: 1.5 * HOUR },
    )

    assert.deepEqual([now.name, now.elapsed, now.remaining], ['a', 1800, 1800])
})

test('until the server starts the scheduled clip the filler stays on screen', () => {
    const now = onAirNow(status('filler/ny.mp4', 20), { ...context, position: HOUR + 5 })

    assert.deepEqual([now.kind, now.remaining], ['filler', null])
})

test('a clip removed while on air is still named from the server status', () => {
    const now = onAirNow(status('/data/media/old.mp4', 10), { ...context, clips: [], position: 500 })

    assert.deepEqual([now.kind, now.name, now.remaining], ['clip', 'old', 20])
})

test('elapsed time survives midnight', () => {
    const now = onAirNow(status('/data/media/old.mp4', 10 - 86400), { ...context, clips: [], position: 500 })

    assert.equal(now.elapsed, 10)
})

test('live input is not counted down', () => {
    const now = onAirNow(status('/data/media/a.mp4', 5, { ingest: true }), { ...context, position: HOUR + 5 })

    assert.deepEqual([now.kind, now.name, now.remaining], ['live', 'Прямой эфир', null])
})

test('a live reservation without OBS is filler until its end', () => {
    const clips = [live(HOUR)]
    const media = { source: '/data/media/filler/ny.mp4', title: 'Прямой эфир', in: 0, out: 30, duration: 30 }
    const now = onAirNow(status('', 5, { media }), { ...context, clips, position: HOUR + 600 })

    assert.deepEqual([now.kind, now.name, now.start, now.remaining], ['filler', 'Заставка', HOUR, HOUR - 600])
    assert.equal(isLocked(clips[0]!, HOUR + 600, true), true)
    const none = onAirNow(status('', 5), { ...context, clips, position: HOUR + 600 })

    assert.equal(none.kind, 'filler')
})

test('OBS on air during a reservation is shown as live', () => {
    const now = onAirNow(status('/data/media/filler/ny.mp4', 5, { ingest: true, ingest_listener_name: 'OBS' }), {
        ...context,
        clips: [live(HOUR)],
        position: HOUR + 600,
    })

    assert.deepEqual([now.kind, now.name, now.remaining], ['live', 'OBS', null])
})

const edges = ({ start, in: from, out, duration }: Clip) => [start, from, out, duration]

test('trimming moves one edge and keeps the other one in place', () => {
    const one = clip('a', HOUR, 600)

    assert.deepEqual(edges(trimClip(one, 'start', HOUR + 100, [one], { from: 0 })), [HOUR + 100, 100, 600, 500])
    assert.deepEqual(edges(trimClip(one, 'end', HOUR + 500, [one], { from: 0 })), [HOUR, 0, 500, 500])
    assert.equal(trimClip(one, 'end', HOUR + 500, [one], { from: 0 }).raw.duration, 600)
})

test('a trimmed edge comes back up to the limits of the file', () => {
    const one = clip('a', HOUR, 600)
    const both = trimClip(trimClip(one, 'start', HOUR + 100, [], { from: 0 }), 'end', HOUR + 500, [], { from: 0 })

    assert.deepEqual(edges(both), [HOUR + 100, 100, 500, 400])
    assert.deepEqual(edges(trimClip(both, 'start', 0, [], { from: 0 })), [HOUR, 0, 500, 500])
    assert.deepEqual(edges(trimClip(both, 'end', 9 * HOUR, [], { from: 0 })), [HOUR + 100, 100, 600, 500])
})

test('a trimmed edge stops at neighbours, the past, the day end and the shortest length', () => {
    const cut = { ...clip('a', HOUR, 600), in: 200, out: 400, duration: 200 }
    const before = clip('b', HOUR - 100, 50)
    const after = clip('c', HOUR + 250, 50)
    const day = [before, cut, after]

    assert.deepEqual(edges(trimClip(cut, 'start', 0, day, { from: 0 })), [HOUR - 50, 150, 400, 250])
    assert.deepEqual(edges(trimClip(cut, 'end', 2 * HOUR, day, { from: 0 })), [HOUR, 200, 450, 250])
    assert.equal(trimClip(cut, 'start', 0, [cut], { from: HOUR - 20 }).start, HOUR - 20)
    assert.equal(trimClip(cut, 'start', 0, [cut], { from: HOUR + 60 }).start, HOUR)
    assert.equal(trimClip(cut, 'end', 2 * HOUR, [cut], { from: 0, length: HOUR + 230 }).duration, 230)
    assert.deepEqual(edges(trimClip(cut, 'start', 2 * HOUR, day, { from: 0 })), [HOUR + 195, 395, 400, 5])
    assert.deepEqual(edges(trimClip(cut, 'end', 0, day, { from: 0 })), [HOUR, 200, 205, 5])
    const short = clip('d', HOUR, 3)
    assert.deepEqual(edges(trimClip(short, 'end', 0, [], { from: 0 })), edges(short))
})

test('an edge does not leave a piece the server would skip', () => {
    const one = clip('a', HOUR, 29.03)

    assert.equal(trimClip(one, 'end', HOUR + 29, [], { from: 0 }).out, 29.03)
    assert.equal(trimClip(one, 'start', HOUR + 0.4, [], { from: 0 }).start, HOUR)
})

test('an edge snaps to a neighbour, then to five minutes, else to a second', () => {
    const day = [clip('a', HOUR + 40, 60)]

    assert.equal(snapEdge(HOUR + 20, day, 30), HOUR + 40)
    assert.equal(snapEdge(HOUR + 12, day, 20), HOUR)
    assert.equal(snapEdge(HOUR + 20.4, day, 4), HOUR + 20)
    assert.equal(snapEdge(HOUR + 38, day, 4, day[0]!.id), HOUR + 38)
})

test('a trimmed clip survives saving and can still be restored', () => {
    const one = trimClip(clip('a', HOUR, 600), 'start', HOUR + 100, [], { from: 0 })
    const program = clipsToProgram([one])
    const [read] = programToClips(program)

    assert.deepEqual(program[1], { source: 'a.mp4', in: 100, out: 600, duration: 600 })
    assert.deepEqual(edges(read!), edges(one))
    assert.deepEqual(edges(trimClip(read!, 'start', 0, [], { from: 0 })), [HOUR, 0, 600, 600])
})

test('own fillers on both sides follow the trimmed edges', () => {
    const one = clip('a', HOUR, 600)
    const own = (start: number, end: number) => ({ start, end, source: 'f.mp4', name: 'f', loop: 30, raw: {} })
    const spans = (item: Clip) =>
        followGaps([own(0, HOUR), own(HOUR + 600, 2 * HOUR)], gapsOf([item], 2 * HOUR)).map(({ start, end }) => [
            start,
            end,
        ])

    assert.deepEqual(spans(trimClip(one, 'start', HOUR + 100, [], { from: 0 })), [
        [0, HOUR + 100],
        [HOUR + 600, 2 * HOUR],
    ])
    assert.deepEqual(spans(trimClip(one, 'end', HOUR + 500, [], { from: 0 })), [
        [0, HOUR],
        [HOUR + 500, 2 * HOUR],
    ])
})

test('undo tells apart the same slot with another part of the file', () => {
    const first = { ...clip('a', HOUR, 600), in: 0, out: 500, duration: 500 }
    const second = { ...first, in: 100, out: 600 }
    const step = { date: '2026-12-22', clips: [first], fillers: [] }

    assert.equal(canRevert([second], [first], { position: 0, from: 0 }), true)
    assert.equal(canRevert([second], [first], { position: HOUR + 10, from: 2 * HOUR }), false)
    assert.equal(forgetInHistory([step], 'x.mp4', () => ({ clips: [second], fillers: [] })).length, 1)
})
