import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readUnchanged, snapshot, syncProgram } from '../playlistSync.ts'
import type { ProgramItem } from '../types.ts'

const item = (source: string, out = 60): ProgramItem => ({ source, in: 0, out, duration: out })
const playlist = (program: ProgramItem[]) => ({ exists: true, channel: 'c', date: 'd', program })

/** Сервер в памяти. Как настоящий, возвращает поля в своём порядке. `hooks` срабатывают один раз. */
function createServer(program: ProgramItem[] = []) {
    const server = {
        program,
        writes: 0,
        afterWrite: undefined as (() => void) | undefined,
        beforeRead: undefined as (() => void) | undefined,
        async read() {
            const hook = server.beforeRead
            server.beforeRead = undefined
            hook?.()
            return playlist(server.program.map(({ source, ...rest }) => ({ ...rest, source })))
        },
        async write(next: ProgramItem[]) {
            server.writes++
            server.program = next
            const hook = server.afterWrite
            server.afterWrite = undefined
            hook?.()
        },
    }
    return server
}

const fail = () => {
    throw new TypeError('нет связи')
}
const start = async (server: ReturnType<typeof createServer>) => ({
    saved: snapshot(await server.read()),
    sent: null as string | null,
})

test('an edit is written once and the next one goes through', async () => {
    const server = createServer([item('a')])
    const state = await start(server)

    assert.equal(await syncProgram(() => [item('a'), item('b')], state, server), null)
    assert.equal(await syncProgram(() => [item('a'), item('b')], state, server), null)
    assert.equal(server.writes, 1)
    assert.equal(await syncProgram(() => [item('b')], state, server), null)
    assert.deepEqual(server.program, [item('b')])
})

test('our own version is recognised after the check read failed', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.afterWrite = () => (server.beforeRead = fail)

    await assert.rejects(syncProgram(() => [item('b')], state, server))
    assert.equal(await syncProgram(() => [item('b'), item('c')], state, server), null)
    assert.deepEqual(server.program, [item('b'), item('c')])
})

test('a write that reached the server but lost its answer is ours too', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.afterWrite = fail

    await assert.rejects(syncProgram(() => [item('b')], state, server))
    assert.equal(await syncProgram(() => [item('b')], state, server), null)
    assert.equal(server.writes, 1)
})

test('a version written by another window right after ours is returned, not overwritten', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.afterWrite = () => (server.program = [item('чужой')])

    const foreign = await syncProgram(() => [item('b')], state, server)

    assert.deepEqual(foreign?.program, [item('чужой')])
    assert.deepEqual(server.program, [item('чужой')])
})

test('another window wins when it wrote while our check was failing', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.afterWrite = () => (server.beforeRead = fail)

    await assert.rejects(syncProgram(() => [item('b')], state, server))
    server.program = [item('чужой')]

    assert.deepEqual((await syncProgram(() => [item('b')], state, server))?.program, [item('чужой')])
    assert.equal(server.writes, 1)
})

test('a day changed elsewhere before the edit is never overwritten', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.program = [item('a', 30)]

    assert.deepEqual((await syncProgram(() => [item('b')], state, server))?.program, [item('a', 30)])
    assert.equal(server.writes, 0)
})

test('the same list written by another window is not a conflict', async () => {
    const server = createServer([item('a')])
    const state = await start(server)
    server.program = [item('b')]

    assert.equal(await syncProgram(() => [item('b')], state, server), null)
    assert.equal(server.writes, 0)
    assert.equal(await syncProgram(() => [item('c')], state, server), null)
    assert.deepEqual(server.program, [item('c')])
})

test('a list that does not fit the fresh version is not written', async () => {
    const server = createServer([item('a')])
    const state = await start(server)

    assert.deepEqual((await syncProgram(() => null, state, server))?.program, [item('a')])
    assert.equal(server.writes, 0)
})

test('ответ, начатый до правки, не заменяет уже записанный день', async () => {
    const old = playlist([])
    const day = { saved: 'до правки' }
    const read = async () => old

    assert.equal(await readUnchanged(read, () => [day.saved]), old)
    const slow = async () => {
        day.saved = 'после правки'
        return old
    }
    assert.equal(await readUnchanged(slow, () => [day.saved]), null)
})
