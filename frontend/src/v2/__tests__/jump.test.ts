import assert from 'node:assert/strict'
import test from 'node:test'

import {
    airAt,
    createCuts,
    guessOut,
    jumpStart,
    nextClip,
    previousClip,
    replayOf,
    switchFuture,
    type Whole,
} from '../jump.ts'
import { placeOnAir } from '../onAir.ts'
import { programToClips } from '../schedule.ts'
import type { Clip } from '../types.ts'

const LENGTH = 86400
const clip = (id: string, start: number, duration: number, kind: Clip['kind'] = 'clip'): Clip => ({
    id,
    kind,
    name: id,
    source: `${id}.mp4`,
    start,
    duration,
    in: 0,
    out: duration,
    raw: { source: `${id}.mp4`, in: 0, out: duration, duration },
})
const [a, b, c] = [clip('a', 100, 100), clip('b', 300, 100), clip('c', 600, 100)]
const view = (clips: readonly Clip[]) =>
    clips.map(({ source, start, duration }) => [source.slice(0, 1), Math.floor(start), Math.round(duration)])

function next(clips: readonly Clip[], position: number) {
    const start = jumpStart(position)

    return placeOnAir(clips, { ...nextClip(clips, position)!, start }, start)
}
/** Без памяти браузера: прежний конец узнаём по расписанию. */
function back(clips: readonly Clip[], position: number) {
    const start = jumpStart(position)
    const last = previousClip(clips, position)!
    const out = guessOut(last, clips)

    return placeOnAir(clips, replayOf({ ...last, out, duration: out - last.in }, start, clips, LENGTH)!, start)
}

test('начало под LIVE всегда с долями секунды', () => {
    assert.equal(jumpStart(10), 10.001)
    assert.equal(jumpStart(10.25), 10.25)
})

test('«Следующий» обрывает ролик, остальные на месте', () => {
    assert.deepEqual(view(next([a, b, c], 150)), [
        ['a', 100, 50],
        ['b', 150, 100],
        ['c', 600, 100],
    ])
    // Во время заставки обрывать нечего.
    assert.deepEqual(view(next([a, b, c], 250)), [
        ['a', 100, 100],
        ['b', 250, 100],
        ['c', 600, 100],
    ])
    assert.equal(nextClip([a, b, c], 650), null)
})

test('«Следующий», потом «Предыдущий»: ролик возвращается целиком, показанное на месте', () => {
    assert.deepEqual(view(back(next([a, b, c], 150), 180)), [
        ['a', 100, 50],
        ['b', 150, 30],
        ['a', 180, 100],
        ['c', 600, 100],
    ])
})

test('«Предыдущий» дважды возвращает ролик, который шёл до первого нажатия', () => {
    assert.deepEqual(view(back(back([a, b, c], 350), 370)), [
        ['a', 100, 100],
        ['b', 300, 50],
        ['a', 350, 20],
        ['b', 370, 100],
        ['c', 600, 100],
    ])
})

test('«Предыдущий» во время заставки повторяет ролик перед ней', () => {
    assert.deepEqual(view(back([a, b, c], 250)), [
        ['a', 100, 100],
        ['a', 250, 50],
        ['b', 300, 100],
        ['c', 600, 100],
    ])
})

test('в начале дня повторять нечего, прямой эфир не повторяется', () => {
    assert.equal(previousClip([a, b], 50), null)
    assert.equal(previousClip([a, b], 150), null)
    assert.equal(previousClip([clip('live', 0, 90, 'live'), a], 150), null)
})

test('повтор обрывается следующим по расписанию и концом дня', () => {
    assert.equal(replayOf(b, 550, [c], LENGTH)?.duration, 50)
    assert.equal(replayOf(b, LENGTH - 30, [], LENGTH)?.duration, 30)
    assert.equal(replayOf(b, 599.5, [c], LENGTH), null)
})

test('после перезагрузки страницы обрыв виден по расписанию', () => {
    const program = next([a, b, c], 150).map(({ raw, in: from, out }) => ({ ...raw, in: from, out }))
    const [first, second] = programToClips([{ source: '', in: 0, out: 100, duration: 100 }, ...program])
    const trimmed = { ...a, out: 60, duration: 60 }

    assert.equal(Math.round(first!.out), 50)
    assert.equal(guessOut(first!, [first!, second!]), 100)
    // Обрезку человека, после которой ролик стоит на целой секунде, не трогаем.
    assert.equal(guessOut(trimmed, [trimmed, clip('b', 160, 100)]), 60)
})

test('браузер помнит, каким был ролик, и для другого окна', () => {
    const items = new Map<string, string>()
    const storage = {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
    } as Storage
    const whole: Whole = { in: 0, out: 80, layers: [] }

    createCuts(() => storage).remember(1, '2026-12-23', a, whole)
    assert.deepEqual(createCuts(() => storage).find(1, '2026-12-23', { ...a, id: 'other' }), whole)
    assert.equal(createCuts(() => storage).find(2, '2026-12-23', a), undefined)
    const closed = createCuts(() => {
        throw new Error('закрыто')
    })

    closed.remember(1, '2026-12-23', a, whole)
    assert.equal(closed.find(1, '2026-12-23', a), undefined)
})

test('отмена возвращает будущее, показанное не меняется', () => {
    const before = [a, b, c]
    const after = next(before, 150)
    const undone = switchFuture(after, before, 170)

    assert.deepEqual(view(undone), [
        ['a', 100, 50],
        ['b', 150, 20],
        ['a', 170, 30],
        ['b', 300, 100],
        ['c', 600, 100],
    ])
    assert.equal(undone.find(({ start }) => start === 170)!.in, 70)
    assert.equal(new Set(undone.map(({ id }) => id)).size, undone.length)
    assert.notEqual(airAt(after, 170), airAt(undone, 170))
    // Повтор кончился, дальше всё как было: эфир не дёргаем.
    assert.deepEqual(view(switchFuture(after, before, 650)), view([...after.slice(0, 2), c]))
})
