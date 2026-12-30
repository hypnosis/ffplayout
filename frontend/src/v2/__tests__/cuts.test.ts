import assert from 'node:assert/strict'
import test from 'node:test'

import { createCuts, type Whole } from '../cuts.ts'
import type { Layer } from '../layers.ts'
import type { Clip } from '../types.ts'

const a: Clip = {
    id: 'a',
    kind: 'clip',
    name: 'a',
    source: 'a.mp4',
    start: 100,
    duration: 100,
    in: 0,
    out: 100,
    raw: { source: 'a.mp4', in: 0, out: 100, duration: 100 },
}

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
