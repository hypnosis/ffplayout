import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AirTrace, traceAir } from '../airTrace.ts'
import type { BroadcastStatus, OnAirStatus } from '../types.ts'

const playing = (source: string, patch: Partial<OnAirStatus> = {}): BroadcastStatus => ({
    running: true,
    index: 0,
    ingest: false,
    mode: 'playlist',
    elapsed: 0,
    shift: 0,
    media: { source, in: 0, out: 30, duration: 30 },
    ...patch,
})
const see = (last: AirTrace | null, status: BroadcastStatus, time: number, watched = true) =>
    traceAir(last, status, { time, watched })
/** Общая заставка: сервер помечает её сам. */
const filler = (source: string, patch: Partial<OnAirStatus> = {}) =>
    playing(source, { media: { source, in: 0, out: 30, duration: 30, is_placeholder: true }, ...patch })

test('the moment of a change is kept while the same thing is on air', () => {
    const clip = see(null, playing('a.mp4'), 1000, false)
    const filler = see(clip, playing('ny.mp4'), 5000)

    assert.equal(clip?.since, null)
    assert.equal(filler?.since, 5000)
    assert.equal(see(filler, playing('ny.mp4'), 9000), filler)
    // Перезагрузили страницу: в эфире всё ещё то же самое.
    assert.equal(see(filler, playing('ny.mp4'), 90_000, false), filler)
    // Между показами заставки файла на миг нет.
    assert.equal(see(filler, playing(''), 9000), filler)
})

test('a change nobody watched has no moment', () => {
    const filler = { key: 'ny.mp4', shift: 0, since: 5000 }

    assert.equal(see(filler, playing('a.mp4'), 9000, false)?.since, null)
    assert.equal(see(null, playing('ny.mp4'), 9000)?.since, null)
})

test('undo and next leave no old moment', () => {
    const filler = see({ key: 'a.mp4', shift: 0, since: 1000 }, playing('ny.mp4'), 5000)
    const returned = see(filler, playing('a.mp4'), 7000)

    assert.equal(returned?.since, 7000)
    assert.equal(see(returned, playing('ny.mp4'), 9000)?.since, 9000)
    assert.equal(see(filler, playing('ny.mp4', { shift: 600 }), 8000)?.since, 8000)
})

test('stop, live ingest and own filler are changes, files of a filler folder are not', () => {
    const folder = see({ key: 'a.mp4', shift: 0, since: 1000 }, filler('fill/1.mp4'), 5000)

    assert.equal(see(folder, filler('fill/2.mp4'), 6000), folder)
    assert.equal(see(folder, { running: false }, 6000)?.since, 6000)
    assert.equal(see(folder, playing('fill/1.mp4', { ingest: true }), 6000)?.since, 6000)
})
