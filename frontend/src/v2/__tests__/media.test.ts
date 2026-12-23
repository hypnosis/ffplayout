import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_UPLOAD_BYTES } from '../../composables/uploadRetry.ts'
import {
    countFiles,
    durationText,
    type FolderListing,
    findFiles,
    flatRows,
    folderLoss,
    freeFolderName,
    isPicture,
    isTaken,
    listFiles,
    nameProblem,
    pictureFormat,
    picturesOf,
    serverFile,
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

test('a file is uploaded under the name the server gives it', async () => {
    const source = new File(['film'], 'Кто: "там"?*<1>|\u0007.mp4', { type: 'video/mp4', lastModified: 5 })
    const file = serverFile(source)
    const plain = new File([], 'День 2, концовка; #1.mp4')

    assert.equal(file.name, 'Кто там1.mp4')
    assert.deepEqual([file.type, file.lastModified, await file.text()], ['video/mp4', 5, 'film'])
    assert.equal(serverFile(plain), plain)
    assert.notEqual(nameProblem(serverFile(new File([], '???.mp4')).name), '')
})

test('videos the server will show and pictures can be uploaded', () => {
    const allowed = ['mp4', 'mkv', 'webm']

    assert.equal(uploadProblem({ name: 'a.MP4', type: 'video/mp4', size: 1 }, allowed), '')
    assert.equal(uploadProblem({ name: 'a.mkv', type: '', size: 1 }, allowed), '')
    assert.equal(
        uploadProblem({ name: 'a.pdf', type: 'application/pdf', size: 1 }, allowed),
        'не подходит, нужно видео или картинка PNG, JPG, WebP',
    )
    for (const name of ['a.png', 'a.JPG', 'a.jpeg', 'a.webp']) {
        assert.equal(uploadProblem({ name, type: '', size: 1 }, allowed), '')
    }
    assert.match(uploadProblem({ name: 'a.png', type: 'image/png', size: 51 * 1024 ** 2 }, allowed), /больше 50 МБ/)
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

/** Папка с роликами и картинками, порядок имён — как на сервере. */
const mixed = (path: string, subfolders: string[], names: string[]): FolderListing => ({
    ...content(
        path,
        subfolders,
        names.filter((name) => name.endsWith('.mp4')),
    ),
    images: picturesOf(path, names),
    names,
})
const library = {
    '': mixed('', ['Записи', 'Оформление'], ['Фон.png']),
    Записи: mixed('Записи', [], ['Открытый урок.mp4']),
    Оформление: mixed(
        'Оформление',
        ['Новый год'],
        ['Заставка.mp4', 'Ёлка.JPEG', 'Рамка.webp', 'Смета.pdf', 'Титры.mp4'],
    ),
    'Оформление/Новый год': mixed('Оформление/Новый год', [], ['Ёлка 2.png', 'анимация.gif']),
}

test('search looks in every folder by name only, ignoring case and ё', () => {
    const search = (query: string) => findFiles(listFiles(library), query).map(({ path }) => path)

    assert.deepEqual(search(' елка '), ['Оформление/Ёлка.JPEG', 'Оформление/Новый год/Ёлка 2.png'])
    assert.deepEqual(search('ЁЛКА 2'), ['Оформление/Новый год/Ёлка 2.png'])
    assert.deepEqual(search('Е\u0308лка 2'), ['Оформление/Новый год/Ёлка 2.png'])
    assert.deepEqual(search('Оформление'), [])
    assert.deepEqual(search('png'), [])
})

test('pictures are listed between clips but never counted as clips', () => {
    const { Оформление: design } = library
    const rows = treeRows({ folders: { '': { ...design, folders: [] } }, opened: [], errors: {}, uploads: [] })

    assert.deepEqual(
        rows.map((row) => row.type === 'file' && row.file.name),
        ['Заставка', 'Ёлка', 'Рамка', 'Титры'],
    )
    assert.equal(countFiles(library, ''), 3)
    assert.equal(
        countFiles(library, '', () => true),
        7,
    )
    assert.deepEqual(design.images?.map(pictureFormat), ['JPG', 'WEBP'])
})

test('a list of pictures hides folders without them and tells when it is not complete', () => {
    const keys = (folders: Parameters<typeof treeRows>[0]['folders'], errors = {}) =>
        treeRows({ folders, errors, opened: [], uploads: [], suits: isPicture, skipEmpty: true }).map((row) =>
            row.type === 'note' ? row.note : row.key,
        )

    assert.deepEqual(keys(library), ['folder:Оформление', 'file:Фон.png'])
    assert.deepEqual(keys({ '': library[''] }), ['file:Фон.png', 'loading'])
    assert.deepEqual(keys({ '': library[''] }, { Записи: 'нет связи' }), ['file:Фон.png', 'error'])
    assert.deepEqual(keys({ '': mixed('', [], ['a.mp4']) }), ['empty'])
})

test('a picture may share its name with a clip but not with another picture', () => {
    const folder = mixed('', [], ['a.mp4', 'b.png'])

    assert.equal(isTaken(folder, 'a.png', false), false)
    assert.equal(isTaken(folder, 'b.mp4', false), false)
    assert.equal(isTaken(folder, 'B.jpg', false), true)
})

test('the question about a folder counts everything that will be lost', () => {
    assert.equal(folderLoss(library, 'Оформление'), 'В папке 7 файлов. Вернуть их будет нельзя.')
    assert.equal(folderLoss(library, 'Записи'), 'В папке 1 файл. Вернуть его будет нельзя.')
    assert.equal(folderLoss({ '': mixed('', [], []) }, ''), '')
})

test('a picture for a layer keeps its format and gets its own error text', () => {
    assert.equal(freeImageName('Рамка.webp', ['рамка.png'], '.png'), 'Рамка 2.png')
    assert.equal(imageProblem({ name: 'a.gif', type: 'image/gif', size: 1 }, 'Не подходит'), 'Не подходит')
})
