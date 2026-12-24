import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'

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

const film = { target: 'target', uploadKey: 'film', batchId: 'a' }

test('the next upload of a cancelled file waits for the server and gets a new id', async () => {
    useStorage(memoryStorage())
    const page = await openPage()
    let answer!: (removed: boolean) => void
    let free = false

    page.rememberBatch('film', 'a')
    void page.discardBatch({ ...film, remove: () => new Promise((resolve) => (answer = resolve)) })
    const waiting = page.whenDiscarded('target').then(() => (free = true))

    await page.whenDiscarded('another')
    assert.equal(free, false)
    answer(true)
    await waiting
    assert.equal(page.findBatch('film'), undefined)
})

test('a removal without an answer is repeated before the next upload', async () => {
    useStorage(memoryStorage())
    const page = await openPage()
    let requests = 0
    const remove = async () => {
        if (++requests < 3) throw new TypeError('offline')
        return true
    }

    page.rememberBatch('film', 'a')
    await page.discardBatch({ ...film, remove })
    await page.whenDiscarded('target')
    assert.equal(page.findBatch('film'), 'a')
    await page.whenDiscarded('target')
    assert.equal(page.findBatch('film'), undefined)
    await page.whenDiscarded('target')
    assert.equal(requests, 3)
})

test('a server that cannot remove uploads is asked once, and the upload can be resumed', async () => {
    useStorage(memoryStorage())
    const page = await openPage()
    let requests = 0

    page.rememberBatch('film', 'a')
    await page.discardBatch({ ...film, remove: async () => ++requests < 0 })
    await page.whenDiscarded('target')
    assert.equal(requests, 1)
    assert.equal(page.findBatch('film'), 'a')
})

test('a late answer does not forget the id of a newer upload', async () => {
    useStorage(memoryStorage())
    const page = await openPage()

    page.rememberBatch('film', 'b')
    await page.discardBatch({ ...film, remove: async () => true })
    assert.equal(page.findBatch('film'), 'b')
})

test('without a connection the next upload does not wait forever', async () => {
    useStorage(memoryStorage())
    const page = await openPage()

    mock.timers.enable({ apis: ['setTimeout'] })
    const waiting = page.discardBatch({ ...film, remove: () => new Promise(() => {}) })

    mock.timers.tick(5000)
    await waiting
    mock.timers.reset()
})
