import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDrafts, type Draft, lateClips, mergeDraft, missedClips, reviveDraft, saveView } from '../drafts.ts'
import { createClip } from '../schedule.ts'
import type { Clip } from '../types.ts'

const HOUR = 3600
const clip = (name: string, start: number, duration = HOUR) =>
    createClip({ source: `${name}.mp4`, name, duration, kind: 'clip' }, start)
const filler = (source: string, start: number, end: number) => ({ start, end, source, name: source, loop: 60, raw: {} })
const places = (clips: readonly Clip[]) => clips.map(({ name, start, duration }) => [name, start, duration])
const options = (position: number) => ({ position, running: true, length: 24 * HOUR })
const day = (...clips: Clip[]) => ({ clips, fillers: [] })

function createStorage(): Storage {
    const items = new Map<string, string>()

    return {
        get length() {
            return items.size
        },
        clear: () => items.clear(),
        key: (index) => [...items.keys()][index] ?? null,
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => void items.set(key, value),
        removeItem: (key) => void items.delete(key),
    }
}

const draft = (date: string, savedAt = 1): Draft => ({
    date,
    clips: [clip('a', HOUR)],
    fillers: [],
    saved: '[]',
    sent: 'отпечаток',
    channelName: 'c',
    savedAt,
})

test('two windows keep their own drafts of the same day', () => {
    const storage = createStorage()
    const [one, two] = ['w1', 'w2'].map((owner) => createDrafts(owner, () => storage))

    assert.equal(one!.write(1, draft('2026-12-23', 5)), true)
    two!.write(1, draft('2026-12-23', 3))
    two!.write(2, draft('2026-12-23'))
    assert.deepEqual(
        one!.list(1).map(({ owner }) => owner),
        ['w2', 'w1'],
    )
    two!.remove(1, '2026-12-23')
    assert.deepEqual(one!.list(1), [
        { owner: 'w1', draft: { ...draft('2026-12-23', 5), clips: one!.list(1)[0]!.draft.clips } },
    ])
    one!.remove(2, '2026-12-23', 'w2')
    assert.deepEqual(two!.list(2), [])
})

test('a full or closed storage and a broken draft never throw', () => {
    const closed = createDrafts('w', () => {
        throw new Error('закрыто')
    })
    const storage = createStorage()
    storage.setItem('pult-draft|1|2026-12-23|w', '{"clips":')

    assert.equal(closed.write(1, draft('d')), false)
    assert.deepEqual(closed.list(1), [])
    closed.remove(1, 'd')
    assert.deepEqual(createDrafts('w', () => storage).list(1), [])
    assert.equal(storage.length, 0)
})

test('clips from a draft never share an id with clips of this page', () => {
    const old = draft('d')

    assert.notEqual(reviveDraft(old).clips[0]!.id, old.clips[0]!.id)
})

test('a late draft changes only the future', () => {
    const [passed, onAir] = [clip('прошёл', 0), clip('идёт', HOUR)]
    const own = { ...onAir, id: 'свой' }
    // Без связи добавили ролик, время которого уже прошло, и ролик на вечер.
    const merged = mergeDraft(
        day(passed, onAir, clip('убран', 5 * HOUR)),
        day(clip('опоздал', 600, 60), own, clip('вечер', 20 * HOUR)),
        options(1.5 * HOUR),
    )

    assert.deepEqual(places(merged!.clips), [
        ['прошёл', 0, HOUR],
        ['идёт', HOUR, HOUR],
        ['вечер', 20 * HOUR, HOUR],
    ])
    // Выбранный ролик остаётся выбранным.
    assert.equal(merged!.clips[1]!.id, 'свой')
})

test('a draft that lands on the clip on air asks, and «mine» ends that clip earlier', () => {
    const server = day(clip('идёт', HOUR, 2 * HOUR))
    const mine = day(clip('мой', 2 * HOUR))

    assert.equal(mergeDraft(server, mine, options(1.5 * HOUR)), null)
    const forced = mergeDraft(server, mine, { ...options(1.5 * HOUR), force: true })!

    assert.deepEqual(places(forced.clips), [
        ['идёт', HOUR, HOUR],
        ['мой', 2 * HOUR, HOUR],
    ])
    assert.equal(forced.clips[0]!.out, HOUR)
})

test('clips whose time passed while offline are named, aired and future ones are not', () => {
    const aired = clip('прошёл', 0)
    const missed = lateClips(
        day(aired),
        day(aired, clip('опоздал', HOUR, 60), clip('вечер', 20 * HOUR)),
        options(1.5 * HOUR),
    )

    assert.deepEqual(
        missed.map(({ name }) => name),
        ['опоздал'],
    )
})

test('the filler on air stays from the server, later ones come from the draft', () => {
    const next = clip('b', 3 * HOUR)
    const merged = mergeDraft(
        { clips: [next], fillers: [filler('старая', 0, 3 * HOUR), filler('хвост', 4 * HOUR, 24 * HOUR)] },
        { clips: [next], fillers: [filler('новая', 0, 3 * HOUR), filler('ночь', 4 * HOUR, 24 * HOUR)] },
        options(HOUR),
    )!

    assert.deepEqual(
        merged.fillers.map(({ source }) => source),
        ['старая', 'ночь'],
    )
})

test('the status line tells unsaved edits from a lost connection', () => {
    const calm = { online: true, unsaved: false, problem: '' as const, justSaved: false }

    assert.equal(saveView(calm), null)
    assert.equal(saveView({ ...calm, justSaved: true }), 'saved')
    assert.equal(saveView({ ...calm, online: false, justSaved: true }), 'offline')
    assert.equal(saveView({ ...calm, unsaved: true, justSaved: true }), null)
    assert.equal(saveView({ ...calm, unsaved: true, online: false, problem: 'refused' }), 'waiting')
    // Поток состояния ещё жив, а запись уже не доходит.
    assert.equal(saveView({ ...calm, unsaved: true, problem: 'link' }), 'waiting')
    assert.equal(saveView({ ...calm, unsaved: true, problem: 'refused' }), 'refused')
})

test('в прошедшем дне не поставлено всё, чего нет на сервере', () => {
    const [aired, late] = [clip('a', HOUR), clip('b', 23.9 * HOUR, 60)]

    assert.deepEqual(places(lateClips(day(aired), day(aired, late), options(24 * HOUR))), [['b', 23.9 * HOUR, 60]])
    assert.deepEqual(lateClips(day(aired, late), day(aired, late), options(24 * HOUR)), [])
})

test('обрезанный без связи ролик, который вышел целиком, пропущенным не считается', () => {
    const whole = clip('a', HOUR)
    const missed = (...late: Clip[]) => places(missedClips(day(whole), late))

    assert.deepEqual(missed(clip('a', HOUR, 600)), [])
    assert.deepEqual(missed(clip('a', 1.5 * HOUR, HOUR / 2)), [])
    assert.deepEqual(missed(clip('b', HOUR), clip('a', 5 * HOUR)), [
        ['b', HOUR, HOUR],
        ['a', 5 * HOUR, HOUR],
    ])
})
