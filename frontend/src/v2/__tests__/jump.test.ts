import assert from 'node:assert/strict'
import test from 'node:test'

import {
    airAt,
    createCuts,
    jumpStart,
    nextClip,
    previousClip,
    replayOf,
    splitBySwitch,
    switchFuture,
    type Whole,
} from '../jump.ts'
import type { Layer } from '../layers.ts'
import { placeOnAir } from '../onAir.ts'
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
/** `whole` — прежний конец ролика из памяти браузера. */
function back(clips: readonly Clip[], position: number, whole?: number) {
    const start = jumpStart(position)
    const last = previousClip(clips, position)!
    const out = whole ?? last.out

    return placeOnAir(clips, replayOf({ ...last, out, duration: out - last.in }, start, clips, LENGTH)!, start)
}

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
    assert.deepEqual(view(back(next([a, b, c], 150), 180, 100)), [
        ['a', 100, 50],
        ['b', 150, 30],
        ['a', 180, 100],
        ['c', 600, 100],
    ])
})

test('«Предыдущий» дважды возвращает ролик, который шёл до первого нажатия', () => {
    assert.deepEqual(view(back(back([a, b, c], 350), 370, 100)), [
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

test('браузер не помнит обрыв — ролик повторяется до нынешнего конца, обрезанное не выходит', () => {
    const trimmed = { ...a, out: 60, duration: 60 }

    assert.deepEqual(view(back([trimmed, { ...b, start: 160.4 }], 200)).at(-1), ['a', 200, 60])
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
    const pictured = {
        ...whole,
        layers: [{ id: 1, look: { picture: { path: 'dir/x.png', name: 'x.png' } } }] as Layer[],
    }
    const inside = { ...a, source: 'dir/a.mp4' }

    createCuts(() => storage).remember(1, '2026-12-23', inside, pictured)
    createCuts(() => storage).rename(1, 'dir', 'new')
    const renamed = createCuts(() => storage).find(1, '2026-12-23', { ...a, source: 'new/a.mp4' })
    assert.equal(renamed?.layers[0]?.look.picture?.path, 'new/x.png')
    assert.deepEqual(createCuts(() => storage).find(1, '2026-12-23', a), whole)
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

test('отмена делит ролики на куски и знает, от чего они остались', () => {
    const before = [a, b, c]
    const after = next(before, 150)
    const parts = splitBySwitch(after, before, 170).map(({ piece, origin, past }) => [
        piece.source,
        piece.start,
        origin.duration,
        past,
    ])

    assert.deepEqual(parts, [
        ['b.mp4', 150, 100, true],
        ['a.mp4', 170, 100, false],
    ])
    assert.deepEqual(splitBySwitch(after, before, 650), [])
})
