import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
    addDays,
    broadcastDate,
    collapseMiddle,
    findPastRecordings,
    foldersOverlap,
    storageRelative,
    upcomingDate,
} from '../pastRecordings.ts'

const root = '/data/media'
const day = (date: string, ...sources: string[]) => ({ date, program: sources.map((source) => ({ source })) })
const paths = (past: object[], upcoming: object[] = [], keep: string[] = []) =>
    findPastRecordings({ past: past as never, upcoming: upcoming as never, root, keep }).map(({ path }) => path)

test('offers aired files once, oldest first, with their last broadcast day', () => {
    const found = findPastRecordings({
        past: [
            day('2026-12-18', '/data/media/web2.mp4', '/data/media/web1.mp4'),
            day('2026-12-16', '/data/media/web3.mp4'),
            day('2026-12-17', '/data/media/web1.mp4'),
        ],
        upcoming: [],
        root,
        keep: [],
    })
    assert.deepEqual(
        found.map(({ path, date }) => [path, date]),
        [
            ['web3.mp4', '2026-12-16'],
            ['web1.mp4', '2026-12-18'],
            ['web2.mp4', '2026-12-18'],
        ],
    )
})

test('keeps files used today or later, however the playlist spells the path', () => {
    const past = [day('2026-12-17', '/data/media/a/web1.mp4')]
    for (const source of ['/data/media/a/web1.mp4', 'a/web1.mp4', '/data/media//a/./web1.mp4']) {
        assert.deepEqual(paths(past, [day('2026-12-20', source)]), [], source)
    }
    const graphics = { date: '2026-12-20', program: [{ source: 'x.mp4', graphics: [{ source: 'a/web1.mp4' }] }] }
    assert.deepEqual(paths(past, [graphics]), [])
})

test('matches composed and decomposed Cyrillic names', () => {
    const name = 'Весенний эфир.mp4'
    assert.deepEqual(paths([day('2026-12-17', name.normalize('NFD'))], [day('2026-12-20', name.normalize('NFC'))]), [])
})

test('never offers the filler, protected folders, streams or files outside the storage', () => {
    const past = [
        day(
            '2026-12-17',
            '/data/media/filler/filler.mp4',
            '/data/media/00-assets/crane.mp4',
            'rtmp://example.org/live',
            '/etc/web.mp4',
            '/data/media-old/web.mp4',
            '../web.mp4',
            'filler-talk.mp4',
        ),
    ]
    assert.deepEqual(paths(past, [], ['filler/filler.mp4', '00-assets']), ['filler-talk.mp4'])
})

test('an empty setting does not protect the whole storage', () => {
    assert.deepEqual(paths([day('2026-12-17', 'web1.mp4')], [], ['']), ['web1.mp4'])
    assert.equal(storageRelative('/data/media/', root), undefined)
})

test('detects channels that share a storage folder', () => {
    assert.equal(foldersOverlap('/data/media', '/data/media/'), true)
    assert.equal(foldersOverlap('/data/media', '/data/media/channel2'), true)
    assert.equal(foldersOverlap('/data/media', '/data/media2'), false)
})

test('reports the first upcoming day of a file', () => {
    const upcoming = [day('2026-12-25', 'web1.mp4'), day('2026-12-21', '/data/media/web1.mp4')]
    assert.equal(upcomingDate('web1.mp4', upcoming, root), '2026-12-21')
    assert.equal(upcomingDate('web2.mp4', upcoming, root), undefined)
})

test('the broadcast day follows the channel timezone and day start', () => {
    const now = new Date('2026-12-18T22:30:00Z')
    assert.equal(broadcastDate(now, 'Europe/Moscow', 0), '2026-12-19')
    assert.equal(broadcastDate(now, 'Europe/Moscow', 6 * 3600), '2026-12-18')
    assert.equal(addDays('2026-12-31', 1), '2027-01-01')
})

test('collapses only long lists and loses no entry', () => {
    const items = Array.from({ length: 20 }, (_, index) => index)
    const { head, middle, tail } = collapseMiddle(items)
    assert.deepEqual([head.length, middle.length, tail.length], [3, 15, 2])
    assert.deepEqual([...head, ...middle, ...tail], items)
    assert.equal(collapseMiddle(items.slice(0, 6)).middle.length, 0)
})
