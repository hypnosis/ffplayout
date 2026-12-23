import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServerClock } from '../clock.ts'
import { clockText, dayName, hoursMinutes, lengthText, timer } from '../format.ts'

test('rounded server headers narrow the clock difference down', () => {
    const clock = createServerClock()
    const difference = 5300
    assert.equal(clock.offset(), null)

    for (let sentAt = 0; sentAt < 10_000; sentAt += 730) {
        const server = sentAt + 20 + difference
        clock.observe({ dateMs: Math.floor(server / 1000) * 1000, sentAt, receivedAt: sentAt + 40 })
    }
    assert.ok(Math.abs(clock.offset()! - difference) < 150)
})

test('a moved clock replaces the old difference', () => {
    const clock = createServerClock()
    clock.observe({ dateMs: 1000, sentAt: 1000, receivedAt: 1010 })
    clock.observe({ dateMs: 90_000, sentAt: 2000, receivedAt: 2010 })

    assert.ok(Math.abs(clock.offset()! - 88_500) < 600)
})

test('times are written as in the interface', () => {
    assert.equal(hoursMinutes(86400 + 60), '00:01')
    assert.equal(clockText(48252.9), '13:24:12')
    assert.equal(timer(5052), '1:24:12')
    assert.equal(lengthText(4800), '1 ч 20 мин')
    assert.equal(lengthText(3600), '1 ч')
    assert.equal(lengthText(30), '30 с')
    assert.equal(dayName('2027-01-01', '2026-12-31'), 'Завтра')
    assert.equal(dayName('2026-12-24', '2026-12-22'), '24 декабря')
})
