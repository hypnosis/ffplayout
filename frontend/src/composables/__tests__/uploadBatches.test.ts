import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

/** The module as a freshly opened page sees it. */
const openPage = (): Promise<typeof import('../uploadBatches.ts')> =>
    import(`../uploadBatches.ts?page=${Math.random()}`)

function useStorage(storage: Pick<Storage, 'getItem' | 'setItem'>) {
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
}

function memoryStorage() {
    const items = new Map<string, string>()

    return {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
    }
}

afterEach(() => useStorage(memoryStorage()))

test('an unfinished upload keeps its id after the page is reopened, a finished one does not', async () => {
    useStorage(memoryStorage())
    const first = await openPage()

    first.rememberBatch('film', 'a')
    first.rememberBatch('clip', 'b')
    first.forgetBatch('clip')
    const second = await openPage()

    assert.equal(second.findBatch('film'), 'a')
    assert.equal(second.findBatch('clip'), undefined)
})

test('ids last until a reload when the storage is blocked or damaged', async () => {
    const blocked = () => {
        throw new Error('blocked')
    }

    for (const storage of [
        { getItem: blocked, setItem: blocked },
        { ...memoryStorage(), getItem: () => '{"broken"' },
    ]) {
        useStorage(storage)
        const page = await openPage()

        page.rememberBatch('film', 'a')
        assert.equal(page.findBatch('film'), 'a')
        assert.equal((await openPage()).findBatch('film'), undefined)
    }
})

test('records of abandoned uploads do not pile up', async () => {
    useStorage(memoryStorage())
    const page = await openPage()

    page.rememberBatch('old', 'x')
    for (let index = 0; index < 60; index++) page.rememberBatch(`file ${index}`, 'y')
    const next = await openPage()

    assert.equal(next.findBatch('old'), undefined)
    assert.equal(next.findBatch('file 59'), 'y')
})
