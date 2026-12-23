import assert from 'node:assert/strict'
import test from 'node:test'

import { slotsOf } from '../follow.ts'
import { layerTime } from '../layers.ts'
import { nextClip, previousClip } from '../jump.ts'
import { clipFrom, clipsOn, cutDays, type Days, homeOf, joinDays, missingDay } from '../midnight.ts'
import { airRange, placeOnAir } from '../onAir.ts'
import { cutByNext, findSlot, gapsOf, resizeLive, slotAfter, trimClip } from '../schedule.ts'
import type { Clip } from '../types.ts'

const LENGTH = 86400
const HOUR = 3600
const [YESTERDAY, TODAY, TOMORROW, LATER] = ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26'] as const

const clip = (id: string, start: number, duration: number, from = 0, source = `${id}.mp4`): Clip => ({
    id,
    kind: 'clip',
    name: source,
    source,
    start,
    duration,
    in: from,
    out: from + duration,
    raw: { source, in: from, out: from + duration, duration: 4 * HOUR },
})
const live = (id: string, start: number, duration: number): Clip =>
    resizeLive({ ...clip(id, start, duration, 0, 'rtmp://live'), kind: 'live' }, duration)

const daysOf = (lists: Record<string, Clip[]>): Days =>
    Object.fromEntries(Object.entries(lists).map(([date, clips]) => [date, { clips }]))
const line = (days: Days, date: string) => joinDays(days, LENGTH).map((whole) => clipFrom(whole, date, LENGTH))
const view = (days: Days, date: string) => clipsOn(joinDays(days, LENGTH), date, LENGTH)
const brief = (clips: readonly Clip[] | undefined) =>
    clips?.map(({ source, start, duration, in: from }) => [source, start, duration, from])
/** Дни после правки списка дня `date`. */
function edit(days: Days, date: string, change: (clips: Clip[]) => Clip[], today: string | null = TODAY) {
    const before = line(days, date)
    const changed = cutDays(days, before, change(before), { date, length: LENGTH, today })

    return { days: { ...days, ...daysOf(Object.fromEntries(changed)) }, dates: [...changed.keys()].sort() }
}
const put =
    (item: Clip) =>
    (clips: Clip[]): Clip[] => [...clips.filter(({ id }) => id !== item.id), item]
/** Два часа с 23:00. */
const night = () => edit(daysOf({ [TODAY]: [], [TOMORROW]: [] }), TODAY, put(clip('n', 23 * HOUR, 2 * HOUR))).days

test('ролик на два часа в 23:00 ложится в два дня и виден одним', () => {
    const days = night()

    assert.deepEqual(brief(days[TODAY]!.clips), [['n.mp4', 23 * HOUR, HOUR, 0]])
    assert.deepEqual(brief(days[TOMORROW]!.clips), [['n.mp4', 0, HOUR, HOUR]])
    assert.deepEqual(brief(view(days, TODAY)), [['n.mp4', 23 * HOUR, 2 * HOUR, 0]])
    assert.deepEqual(brief(view(days, TOMORROW)), [['n.mp4', -HOUR, 2 * HOUR, 0]])
    assert.notEqual(days[TODAY]!.clips[0]!.id, days[TOMORROW]!.clips[0]!.id)
})

test('склеиваются только продолжения', () => {
    const first = clip('a', 23 * HOUR, HOUR)
    const count = (tail: Clip) => joinDays(daysOf({ [TODAY]: [first], [TOMORROW]: [tail] }), LENGTH).length

    assert.equal(count(clip('b', 0, HOUR, HOUR, 'a.mp4')), 1)
    // Тот же файл с начала, другой файл и пауза после полуночи.
    assert.equal(count(clip('b', 0, HOUR, 0, 'a.mp4')), 2)
    assert.equal(count(clip('b', 0, HOUR, HOUR)), 2)
    assert.equal(count(clip('b', 5, HOUR, HOUR, 'a.mp4')), 2)
    // Между ними не загружен день.
    assert.equal(joinDays(daysOf({ [TODAY]: [first], [LATER]: [clip('b', 0, 60, HOUR, 'a.mp4')] }), LENGTH).length, 2)
})

test('прямой эфир через полночь — тоже один', () => {
    const { days } = edit(daysOf({ [TODAY]: [], [TOMORROW]: [] }), TODAY, put(live('l', 23 * HOUR, 3 * HOUR)))

    assert.deepEqual(brief(days[TOMORROW]!.clips), [['rtmp://live', 0, 2 * HOUR, 0]])
    assert.deepEqual(brief(view(days, TODAY)), [['rtmp://live', 23 * HOUR, 3 * HOUR, 0]])
})

test('ролик длиннее суток занимает три дня', () => {
    const empty = daysOf({ [TODAY]: [], [TOMORROW]: [], [LATER]: [] })
    const { days, dates } = edit(empty, TODAY, put(clip('n', 23 * HOUR, 26 * HOUR)))

    assert.deepEqual(dates, [TODAY, TOMORROW, LATER])
    assert.deepEqual(brief(days[LATER]!.clips), [['n.mp4', 0, HOUR, 25 * HOUR]])
    assert.equal(joinDays(days, LENGTH).length, 1)
})

test('обрезка с любого края меняет целый ролик', () => {
    const days = night()
    const [whole] = view(days, TODAY)
    const limits = { from: 0, length: 3 * LENGTH }
    const ended = edit(days, TODAY, put(trimClip(whole!, 'end', 24.5 * HOUR, line(days, TODAY), limits)))
    const started = edit(days, TODAY, put(trimClip(whole!, 'start', 23.5 * HOUR, line(days, TODAY), limits)))
    const short = edit(days, TODAY, put(trimClip(whole!, 'end', 23.5 * HOUR, line(days, TODAY), limits)))

    // Конец после полуночи не трогает сегодня, начало до неё — завтра.
    assert.deepEqual(ended.dates, [TOMORROW])
    assert.deepEqual(brief(view(ended.days, TODAY)), [['n.mp4', 23 * HOUR, 1.5 * HOUR, 0]])
    assert.deepEqual(started.dates, [TODAY])
    assert.deepEqual(brief(view(started.days, TODAY)), [['n.mp4', 23.5 * HOUR, 1.5 * HOUR, HOUR / 2]])
    assert.deepEqual(short.days[TOMORROW]!.clips, [])
})

test('сдвиг: раньше, целиком в завтра и обратно', () => {
    const days = night()
    const [whole] = view(days, TODAY)
    const early = edit(days, TODAY, put({ ...whole!, start: 20 * HOUR })).days
    const late = edit(days, TODAY, put({ ...whole!, start: 25 * HOUR })).days

    assert.deepEqual(brief(early[TODAY]!.clips), [['n.mp4', 20 * HOUR, 2 * HOUR, 0]])
    assert.deepEqual(early[TOMORROW]!.clips, [])
    assert.deepEqual(late[TODAY]!.clips, [])
    assert.deepEqual(brief(late[TOMORROW]!.clips), [['n.mp4', HOUR, 2 * HOUR, 0]])
    // Из завтра на полчаса раньше полуночи.
    const [moved] = view(late, TOMORROW)
    const back = edit(late, TOMORROW, put({ ...moved!, start: -HOUR / 2 })).days

    assert.deepEqual(brief(view(back, TODAY)), [['n.mp4', 23.5 * HOUR, 2 * HOUR, 0]])
})

test('удаление убирает обе части, прежние списки возвращают ролик целым', () => {
    const days = night()
    const gone = edit(days, TODAY, () => [])

    assert.deepEqual([gone.days[TODAY]!.clips, gone.days[TOMORROW]!.clips], [[], []])
    // Отмена кладёт прежние списки обоих дней.
    const undone = { ...gone.days, ...Object.fromEntries(gone.dates.map((date) => [date, days[date]!])) }

    assert.deepEqual(brief(view(undone, TODAY)), [['n.mp4', 23 * HOUR, 2 * HOUR, 0]])
})

test('после полуночи вышедшая часть не меняется', () => {
    const days = night()
    const [joined] = joinDays(days, LENGTH)
    const [whole] = view(days, TOMORROW)
    const removed = edit(days, TOMORROW, () => [], TOMORROW)
    const seek = edit(days, TOMORROW, put({ ...whole!, start: -1.5 * HOUR }), TOMORROW)
    const back = edit(days, TOMORROW, put({ ...whole!, start: 600 }), TOMORROW)
    const ids = [...back.days[TODAY]!.clips, ...back.days[TOMORROW]!.clips].map(({ id }) => id)

    assert.equal(homeOf(joined!, TODAY), TODAY)
    assert.equal(homeOf(joined!, TOMORROW), TOMORROW)
    assert.deepEqual(removed.dates, [TOMORROW])
    assert.deepEqual(brief(removed.days[TODAY]!.clips), [['n.mp4', 23 * HOUR, HOUR, 0]])
    assert.deepEqual(brief(seek.days[TOMORROW]!.clips), [['n.mp4', 0, HOUR / 2, 1.5 * HOUR]])
    assert.deepEqual(brief(back.days[TOMORROW]!.clips), [['n.mp4', 600, 2 * HOUR, 0]])
    assert.equal(new Set(ids).size, 2)
})

test('остаток короче секунды не остаётся огрызком', () => {
    const empty = daysOf({ [TODAY]: [], [TOMORROW]: [] })
    const { days, dates } = edit(empty, TODAY, put(clip('n', 23 * HOUR, HOUR + 0.4)))

    assert.deepEqual(dates, [TODAY])
    assert.deepEqual(brief(days[TODAY]!.clips), [['n.mp4', 23 * HOUR, HOUR, 0]])
})

test('завтра занято: ролик обрывается на нём', () => {
    const days = daysOf({ [TODAY]: [], [TOMORROW]: [clip('b', HOUR / 2, HOUR)] })
    const clips = line(days, TODAY)
    const options = { from: 0, length: 3 * LENGTH, dayLength: LENGTH }

    assert.equal(findSlot(23 * HOUR, 2 * HOUR, clips, options), 23 * HOUR)
    assert.equal(slotAfter(23 * HOUR, 2 * HOUR, clips, options), 23 * HOUR)
    const placed = cutByNext(clip('n', 23 * HOUR, 2 * HOUR), clips)

    assert.deepEqual([placed.duration, placed.out], [1.5 * HOUR, 1.5 * HOUR])
    assert.deepEqual(brief(edit(days, TODAY, put(placed)).days[TOMORROW]!.clips), [
        ['n.mp4', 0, HOUR / 2, HOUR],
        ['b.mp4', HOUR / 2, HOUR, 0],
    ])
    // Днём ролик по-прежнему встаёт только туда, где помещается целиком.
    const busy = [clip('x', 10 * HOUR, HOUR), clip('y', 12 * HOUR, 12 * HOUR)]

    assert.equal(findSlot(11 * HOUR, 2 * HOUR, busy, options), 8 * HOUR)
})

test('соседние ролики обоих дней остаются на месте', () => {
    const days = daysOf({ [TODAY]: [clip('a', HOUR, HOUR)], [TOMORROW]: [clip('b', 5 * HOUR, HOUR)] })
    const added = edit(days, TODAY, put(clip('n', 23 * HOUR, 2 * HOUR))).days

    assert.equal(added[TODAY]!.clips[0], days[TODAY]!.clips[0])
    assert.equal(added[TOMORROW]!.clips[1], days[TOMORROW]!.clips[0])
    assert.deepEqual(gapsOf(view(added, TOMORROW), LENGTH)[0], { start: HOUR, end: 5 * HOUR })
})

test('«Следующий» берёт ролик из завтра, только если тот вплотную за эфиром', () => {
    const now = 23 * HOUR
    const days = daysOf({ [TODAY]: [clip('a', 22 * HOUR, 2 * HOUR)], [TOMORROW]: [clip('b', 0, 2 * HOUR)] })
    const next = nextClip(line(days, TODAY), now, LENGTH)!
    const jumped = edit(days, TODAY, (clips) => placeOnAir(clips, { ...next, start: now }, now)).days
    const source = (today: Clip[], tomorrow: Clip[], position: number) =>
        nextClip(line(daysOf({ [TODAY]: today, [TOMORROW]: tomorrow }), TODAY), position, LENGTH)?.source

    assert.equal(next.source, 'b.mp4')
    assert.deepEqual(brief(jumped[TOMORROW]?.clips), [['b.mp4', 0, HOUR, HOUR]])
    assert.deepEqual(brief(view(jumped, TODAY))?.at(-1), ['b.mp4', now, 2 * HOUR, 0])
    // В эфире заставка, или она будет между роликами.
    assert.equal(source([], [clip('b', 18 * HOUR, HOUR)], 10 * HOUR), undefined)
    assert.equal(source([], [clip('b', 0, HOUR)], now), undefined)
    assert.equal(source([clip('a', 22 * HOUR, 2 * HOUR)], [clip('b', 60, HOUR)], now), undefined)
    // Сегодняшний берём и через заставку.
    assert.equal(source([clip('a', 20 * HOUR, HOUR)], [clip('b', 0, HOUR)], 10 * HOUR), 'a.mp4')
})

test('без соседнего дня не меняем ролик, часть которого может быть в нём', () => {
    const part = clip('n', 23 * HOUR, HOUR)
    const whole = { ...part, raw: { ...part.raw, duration: HOUR } }
    const tail = clip('n', 0, HOUR, HOUR)
    const missing = (date: string, was: Clip[], now: Clip[], today = TODAY as string) =>
        missingDay(daysOf({ [date]: was }), [{ date, clips: now }], { length: LENGTH, today })

    assert.equal(missing(TODAY, [part], []), TOMORROW)
    assert.equal(missing(TODAY, [live('l', 23 * HOUR, HOUR)], []), TOMORROW)
    assert.equal(missing(TOMORROW, [tail], []), TODAY)
    // Файл доигран до конца, ролик не тронут, начало уже вышло.
    assert.equal(missing(TODAY, [whole], []), null)
    assert.equal(missing(TODAY, [part], [part, clip('a', 0, HOUR)]), null)
    assert.equal(missing(TOMORROW, [tail], [], TOMORROW), null)
    // Сам день не загружен.
    assert.equal(missingDay({}, [{ date: LATER, clips: [] }], { length: LENGTH, today: TODAY }), LATER)
})

test('«Предыдущий» после полуночи берёт ролик целиком', () => {
    const days = night()
    const previous = previousClip(line(days, TOMORROW), 1.5 * HOUR)

    assert.deepEqual(brief([previous!]), [['n.mp4', -HOUR, 2 * HOUR, 0]])
})

test('перемотка сразу после полуночи доходит до начала ролика', () => {
    const [whole] = view(night(), TOMORROW)
    const range = airRange(whole!, [whole!], { position: 600, length: LENGTH })

    assert.equal(range!.to, 600)
    assert.ok(range!.from < -HOUR)
})

test('для элементов ролик через полночь — один кусок', () => {
    const days = daysOf({
        [YESTERDAY]: [],
        ...Object.fromEntries(Object.entries(night()).map(([k, v]) => [k, [...v.clips]])),
    })
    const zero = layerTime({ date: TODAY, seconds: 0 })
    const own = (apart?: string) =>
        slotsOf(days, LENGTH, apart)
            .filter(({ id }) => id !== null)
            .map(({ start, end, anchor }) => [start - zero, end - zero, anchor - zero])

    assert.deepEqual(own(), [[23 * HOUR, 25 * HOUR, 23 * HOUR]])
    // Под LIVE после полуночи меняется только продолжение.
    assert.deepEqual(own(TOMORROW), [
        [23 * HOUR, LENGTH, 23 * HOUR],
        [LENGTH, 25 * HOUR, 23 * HOUR],
    ])
})
