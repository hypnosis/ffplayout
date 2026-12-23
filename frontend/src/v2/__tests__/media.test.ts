import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_UPLOAD_BYTES } from '../../composables/uploadRetry.ts'
import {
    countFiles,
    durationText,
    flatRows,
    freeFolderName,
    isTaken,
    nameProblem,
    totalBytes,
    treeRows,
    freeImageName,
    imageProblem,
    uploadProblem,
} from '../media.ts'
import type { FolderContent } from '../types.ts'

const content = (path: string, folders: string[], files: string[]): FolderContent => {
    const at = (name: string) => (path ? `${path}/${name}` : name)

    return {
        folders: folders.map((name) => ({ name, path: at(name) })),
        files: files.map((fileName) => ({
            path: at(fileName),
            name: fileName.replace(/\.[^.]+$/, ''),
            fileName,
            folder: path,
            duration: 60,
        })),
    }
}
const folders = {
    '': content('', ['Спина'], ['a.mp4']),
    Спина: content('Спина', ['Декабрь'], ['b.mp4']),
    'Спина/Декабрь': content('Спина/Декабрь', [], ['c.mp4', 'd.mp4']),
}

test('a folder counts nested files and stays unknown until everything is loaded', () => {
    assert.equal(countFiles(folders, 'Спина'), 3)
    assert.equal(countFiles({ ...folders, 'Спина/Декабрь': undefined }, 'Спина'), null)
})

test('tree shows only opened folders, folders first, uploads last', () => {
    const upload = { id: 1, name: 'x.mp4', folder: 'Спина', progress: 0.5 }
    const state = { folders, errors: {}, uploads: [upload] }

    assert.deepEqual(
        treeRows({ ...state, opened: [] }).map((row) => row.key),
        ['folder:Спина', 'file:a.mp4'],
    )
    assert.deepEqual(
        treeRows({ ...state, opened: ['Спина'] }).map((row) => [row.key, row.level]),
        [
            ['folder:Спина', 0],
            ['folder:Спина/Декабрь', 1],
            ['file:Спина/b.mp4', 1],
            ['upload:1', 1],
            ['file:a.mp4', 0],
        ],
    )
})

test('an opened folder without content explains itself', () => {
    const root = { '': content('', ['x'], []) }
    const note = (state: Partial<Parameters<typeof treeRows>[0]>) => {
        const row = treeRows({ folders: root, opened: ['x'], errors: {}, uploads: [], ...state })[1]
        return row?.type === 'note' ? row.note : row?.type
    }

    assert.equal(note({}), 'loading')
    assert.equal(note({ errors: { x: 'нет связи' } }), 'error')
    assert.equal(note({ folders: { ...root, x: content('x', [], []) } }), 'empty')
})

test('the flat list says when some folders are still missing', () => {
    const state = { opened: [], errors: {}, uploads: [] }
    const last = (changes: Partial<Parameters<typeof flatRows>[0]>) => {
        const row = flatRows({ ...state, folders, ...changes }, folders[''].files).at(-1)
        return row?.type === 'note' ? row.note : row?.type
    }

    assert.equal(last({}), 'file')
    assert.equal(last({ folders: { '': folders[''] } }), 'loading')
    assert.equal(last({ folders: { '': folders[''] }, errors: { Спина: 'нет связи' } }), 'error')
})

test('names that look the same on screen are taken, the item itself is not', () => {
    const { Спина: spine } = folders

    assert.equal(isTaken(spine, 'B.mkv', false), true)
    assert.equal(isTaken(spine, 'B.mp4', false, 'Спина/b.mp4'), false)
    assert.equal(isTaken(spine, 'b', true), false)
    assert.equal(isTaken(spine, 'декабрь', true), true)
    assert.equal(freeFolderName(content('', ['Новая папка', 'Новая папка 2'], [])), 'Новая папка 3')
})

test('names that would leave the folder or hide the file are refused', () => {
    assert.equal(nameProblem('День 2, концовка.mp4'), '')
    for (const name of ['a/b', '../x', '.hidden', 'я'.repeat(128)]) assert.notEqual(nameProblem(name), '')
})

test('only files the server will show can be uploaded', () => {
    const allowed = ['mp4', 'mkv', 'webm']

    assert.equal(uploadProblem({ name: 'a.MP4', type: 'video/mp4', size: 1 }, allowed), '')
    assert.equal(uploadProblem({ name: 'a.mkv', type: '', size: 1 }, allowed), '')
    assert.equal(uploadProblem({ name: 'a.pdf', type: 'application/pdf', size: 1 }, allowed), 'не видео')
    assert.match(uploadProblem({ name: 'a.mov', type: 'video/quicktime', size: 1 }, allowed), /mp4, mkv, webm/)
    assert.equal(uploadProblem({ name: 'a.mp4', type: '', size: MAX_UPLOAD_BYTES }, allowed), '')
    assert.match(uploadProblem({ name: 'a.mp4', type: '', size: MAX_UPLOAD_BYTES + 1 }, allowed), /больше \d+ ГБ/)
})

test('exact length keeps seconds and shows hours only when there are any', () => {
    assert.deepEqual([0, 29.97, 90, 600, 3599.6, 7805].map(durationText), [
        '0:00',
        '0:30',
        '1:30',
        '10:00',
        '1:00:00',
        '2:10:05',
    ])
})

test('used space is unknown until every file is measured', () => {
    const size = (bytes: number, duration = 60) => ({ duration, bytes })
    const sizes = {
        'a.mp4': size(1),
        'Спина/b.mp4': size(20),
        'Спина/Декабрь/c.mp4': size(300),
        'Спина/Декабрь/d.mp4': size(4000),
        'removed.mp4': size(50000),
    }

    assert.equal(totalBytes(folders, sizes), 4321)
    assert.equal(totalBytes(folders, { ...sizes, 'a.mp4': undefined }), null)
    assert.equal(totalBytes(folders, { ...sizes, 'a.mp4': size(1, 61) }), null)
    assert.equal(totalBytes({ ...folders, 'Спина/Декабрь': undefined }, sizes), null)
    assert.equal(totalBytes({ '': content('', [], []) }, {}), 0)
})

test('only pictures a browser and the server both open are uploaded as a filler', () => {
    assert.equal(imageProblem({ name: 'a.webp', type: 'image/webp', size: 1 }), '')
    assert.match(imageProblem({ name: 'a.heic', type: 'image/heic', size: 1 }), /JPG, PNG или WebP/)
    assert.match(imageProblem({ name: 'a.png', type: 'image/png', size: 51 * 1024 ** 2 }), /больше 50 МБ/)
})

test('an uploaded picture never replaces a file with the same name', () => {
    assert.equal(freeImageName('Фото.png', []), 'Фото.jpg')
    assert.equal(freeImageName('Фото.png', ['фото.jpg', 'Фото 2.mp4']), 'Фото 3.jpg')
})
