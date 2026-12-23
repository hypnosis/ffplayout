import assert from 'node:assert/strict'
import { test } from 'node:test'
import { serverPath, toConfigPath, toServerPath } from '../paths.ts'

const PATHS = [
    '',
    'a.mp4',
    'media',
    'media/a.mp4',
    'media/media/a.mp4',
    'mediator/a.mp4',
    'data/media/a.mp4',
    'Декабрь/1 a.mp4',
]
const ROOTS = ['/data/media', '/data/media/', '/media', '/media/media', 'media', './data/media']

test('the server strips its own folder name from a bare path', () => {
    assert.equal(serverPath('media/a.mp4', '/data/media'), 'a.mp4')
    assert.equal(serverPath('data/media/a.mp4', '/data/media'), 'a.mp4')
    assert.equal(serverPath('/data/media', '/data/media'), '')
    assert.equal(serverPath('mediator/a.mp4', '/data/media'), 'mediator/a.mp4')
})

test('a prepared path always reaches the same file', () => {
    for (const root of ROOTS) {
        for (const path of PATHS) assert.equal(serverPath(toServerPath(path, root), root), path, `${root}: ${path}`)
    }
})

test('a filler path survives both the save and the load', () => {
    for (const root of ROOTS) {
        for (const path of PATHS) {
            const saved = serverPath(toConfigPath(path, root), root)
            assert.equal(serverPath(saved, root), path, `${root}: ${path}`)
        }
    }
    assert.equal(toConfigPath('00-assets/filler/a.mp4', '/data/media'), '00-assets/filler/a.mp4')
})
