import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createQueue } from '../queue.ts'

/** Эфир, который запоминает, с каким списком ему дали команду. */
function createAir() {
    let busy: Promise<unknown> | undefined
    const air = { list: '', seen: [] as string[] }
    const queue = createQueue(() => busy)
    const send = async () => {
        air.seen.push(air.list)
        busy = new Promise((resolve) => setTimeout(resolve, 5)).then(() => (busy = undefined))
        await busy
        return true
    }

    return { air, reset: () => queue(send) }
}

test('последний список доходит до эфира, даже если правят быстрее, чем он отвечает', async () => {
    const { air, reset } = createAir()
    const edit = (list: string) => {
        air.list = list
        return reset()
    }

    assert.deepEqual(await Promise.all([edit('2 ч'), edit('1 ч'), edit('3 ч')]), [true, true, true])
    // Две ожидавшие команды слились в одну.
    assert.deepEqual(air.seen, ['2 ч', '3 ч'])
    await edit('4 ч')
    assert.deepEqual(air.seen, ['2 ч', '3 ч', '4 ч'])
})
