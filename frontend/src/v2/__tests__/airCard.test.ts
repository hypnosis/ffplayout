import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { readCard, saveCard } from '../airCard.ts'

const ORIGIN = 'http://pult.test'

/** Хранилище браузера: адреса в нём полные, как в настоящем. */
function useCaches() {
    const stored = new Map<string, Response>()
    const full = (address: string) => new URL(address, ORIGIN).href
    const cache = {
        match: async (address: string) => stored.get(full(address))?.clone(),
        put: async (address: string, response: Response) => void stored.set(full(address), response),
        delete: async (address: string) => stored.delete(full(address)),
        keys: async () => [...stored.keys()].map((url) => ({ url })),
    }

    Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } })
}

afterEach(() => Reflect.deleteProperty(globalThis, 'caches'))

test('the saved card opens again, the previous one of the same channel is gone', async () => {
    useCaches()
    await saveCard(1, 'filler/старая.mp4', new Blob(['old']))
    await saveCard(2, 'filler/старая.mp4', new Blob(['other channel']))
    await saveCard(1, 'filler/новая 1.png', new Blob(['new']))

    assert.equal(await (await readCard(1, 'filler/новая 1.png'))?.text(), 'new')
    assert.equal(await readCard(1, 'filler/старая.mp4'), undefined)
    assert.equal(await (await readCard(2, 'filler/старая.mp4'))?.text(), 'other channel')
})

test('without browser storage there is simply no saved card', async () => {
    await saveCard(1, 'a.mp4', new Blob(['a']))
    assert.equal(await readCard(1, 'a.mp4'), undefined)
})

test('storage refused by the browser is not an error', async () => {
    Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: { open: () => Promise.reject(new Error('denied')) },
    })
    await saveCard(1, 'a.mp4', new Blob(['a']))
    assert.equal(await readCard(1, 'a.mp4'), undefined)
})
