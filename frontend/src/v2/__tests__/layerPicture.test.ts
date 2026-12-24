import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { fitHeight, isServerPng, lineBox, lineParts, pictureBox, replate, shapeBox, textBox } from '../layerPicture.ts'
import { type LayerLine, type LayerLook, pictureLook, shapeLook, textLook } from '../layers.ts'
import { endHandle, moveEnd, moveLook, resizeLook } from '../panels/layer/placement.ts'
import { plainSha256, sha256 } from '../sha256.ts'

const canvas = [1920, 1080] as const
const square = [1000, 1000] as const
const line = (change: Partial<LayerLine> = {}): LayerLine => ({ ...shapeLook('line').line!, ...change })
const picture = pictureLook({ path: 'a.png', name: 'a.png' })

test('картинка сохраняет форму, стороны чётные и не больше предела сервера', () => {
    assert.deepEqual(pictureBox(picture, canvas, { width: 400, height: 201 }), {
        position: [1228, 86],
        size: [576, 290],
    })
    const [width, height] = pictureBox({ ...picture, w: 100 }, canvas, { width: 100, height: 5000 }).size

    assert.ok(height <= 8192 && width * height * 4 <= 64 * 1024 ** 2)
    assert.ok(Math.abs(height / width - 50) < 1)
    assert.equal(pictureBox(picture, canvas, { width: 5000, height: 1 }).size[1], 2)
})

test('круг остаётся круглым на кадре любой формы', () => {
    for (const frame of [canvas, square]) {
        const circle = resizeLook(shapeLook('circle'), { x: 5, y: 0 }, frame)
        const [width, height] = shapeBox(circle, frame).size

        assert.equal(width, height)
        assert.ok(Math.abs((circle.h * frame[1]) / 100 - width) <= 1)
    }
    assert.deepEqual(shapeBox(shapeLook('rect'), canvas).size, [576, 302])
})

test('плашка текста: размер букв следует из ширины, длинная строка помещается в предел', () => {
    const { letters, size } = textBox(textLook(), canvas, 5)

    assert.equal(letters, 96)
    assert.deepEqual(size, [596, 178])
    const long = textBox({ ...textLook(), w: 100 }, [3840, 2160], 40)

    assert.equal(long.size[0], 8192)
    assert.ok(long.letters * 41.2 <= 8193)
})

test('круг вокруг текста круглый и вмещает строку целиком', () => {
    for (const frame of [canvas, square]) {
        for (const length of [0.6, 5, 40]) {
            const { letters, size } = textBox({ ...textLook(), plate: 'circle' }, frame, length)

            assert.equal(size[0], size[1])
            assert.ok(size[0] > Math.hypot(length, 1.15) * letters)
        }
    }
})

test('при смене фигуры буквы на месте, а круг не уходит за кадр', () => {
    const centerOf = (look: LayerLook) => {
        const { position, size } = textBox(look, canvas, 5)

        return position.map((start, axis) => start + size[axis]! / 2)
    }
    const near = (one: number[], other: number[]) => one.every((value, axis) => Math.abs(value - other[axis]!) <= 2)
    const middle = { ...textLook(), x: 30, y: 40 }
    const round = replate(middle, 'circle', canvas, 5)

    assert.ok(near(centerOf(round), centerOf(middle)))
    assert.ok(near(centerOf(replate(round, 'none', canvas, 5)), centerOf(middle)))

    const low = textBox(replate(textLook(), 'circle', canvas, 5), canvas, 5)

    assert.ok(low.position[1] + low.size[1] <= canvas[1] + 2)
})

test('линия помещается в свой прямоугольник вместе с наконечниками', () => {
    const plain = lineParts(line(), canvas)

    assert.equal(plain.round, true)
    assert.deepEqual(lineBox(plain), { position: [470, 692], size: [692, 20] })

    const tipped = lineParts(line({ start: 'dot', end: 'arrow' }), canvas)
    const { position, size } = lineBox(tipped)

    assert.equal(tipped.round, false)
    assert.equal(tipped.arrows.length, 1)
    assert.ok(tipped.to.x < 1152, 'линия кончается под стрелкой')
    assert.ok(position[0] <= 480 - tipped.dots[0]!.radius)
    assert.ok(position[0] + size[0] >= 1152)
    for (const { x, y } of tipped.arrows[0]!) {
        assert.ok(x >= position[0] && x <= position[0] + size[0] && y >= position[1] && y <= position[1] + size[1])
    }
})

test('линия у края уходит за кадр, место остаётся чётным', () => {
    const { position } = lineBox(lineParts(line({ x1: 0, y1: 0, y2: 0, width: 6 }), canvas))

    assert.deepEqual(position, [-36, -36])
})

test('слой не уезжает с кадра', () => {
    assert.deepEqual([moveLook(picture, { x: 90, y: -90 })].map(({ x, y }) => [x, y])[0], [95, -3])
    const moved = moveLook(shapeLook('line'), { x: -90, y: 90 }).line!

    assert.deepEqual([moved.x1, moved.x2, moved.y1, moved.y2], [0, 35, 100, 100])
})

test('размер: текст растёт медленнее, прямоугольник по двум сторонам, есть пределы', () => {
    assert.equal(resizeLook(textLook(), { x: 10, y: 50 }, canvas).w, 49)
    const rect = resizeLook(shapeLook('rect'), { x: 10, y: -90 }, canvas)

    assert.deepEqual([rect.w, rect.h], [40, 1])
    assert.equal(resizeLook(picture, { x: -90, y: 0 }, canvas).w, 6)
})

test('конец линии: рядом с ровной встаёт ровно, с Shift — под 45° и внутри кадра', () => {
    assert.equal(moveEnd(line(), 'end', { x: 80, y: 66 }, false, canvas).y2, 65)
    assert.equal(moveEnd(line(), 'end', { x: 80, y: 80 }, false, canvas).y2, 80)

    for (const frame of [canvas, square]) {
        const { x1, y1, x2, y2 } = moveEnd(line(), 'end', { x: 60, y: 120 }, true, frame)
        const dx = ((x2 - x1) * frame[0]) / 100
        const dy = ((y2 - y1) * frame[1]) / 100

        assert.ok(Math.abs(dx - dy) < 1e-6)
        assert.ok(x2 <= 100 && y2 <= 100 + 1e-9)
    }
    assert.equal(moveEnd(line(), 'start', { x: 5, y: 60 }, true, canvas).y1, 65)
    assert.deepEqual(moveEnd(line(), 'end', { x: 25, y: 65 }, false, canvas), line())
})

test('точка стоит за концом линии, но не за кадром', () => {
    const { x, y } = endHandle(line(), 'end', canvas)

    assert.ok(Math.abs(x - 64.375) < 1e-9 && y === 65)
    assert.equal(endHandle(line({ x2: 100 }), 'end', canvas).x, 97)
})

test('сервер берёт обычный PNG сам, остальное перерисовываем', () => {
    const chunk = (name: string, data: number[] = []) => [
        0,
        0,
        0,
        data.length,
        ...Buffer.from(name),
        ...data,
        0,
        0,
        0,
        0,
    ]
    const png = (depth: number, ...rest: number[][]) =>
        Uint8Array.from([
            ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            ...chunk('IHDR', [0, 0, 1, 0, 0, 0, 1, 0, depth, 6, 0, 0, 0]),
            ...rest.flat(),
        ])

    assert.equal(isServerPng(png(8, chunk('tEXt', [1, 2]), chunk('IDAT'))), true)
    assert.equal(isServerPng(png(8, chunk('acTL'), chunk('IDAT'))), false)
    assert.equal(isServerPng(png(8, chunk('eXIf'), chunk('IDAT'))), false)
    assert.equal(isServerPng(png(16, chunk('IDAT'))), false)
    assert.equal(isServerPng(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), false)
})

test('отпечаток без crypto.subtle такой же', async () => {
    for (const length of [0, 3, 55, 56, 64, 1000]) {
        const data = Uint8Array.from({ length }, (_, index) => (index * 7) % 256)
        const expected = createHash('sha256').update(data).digest('hex')

        assert.equal(plainSha256(data), expected)
        assert.equal(await sha256(data), expected)
    }
})

test('высокая картинка уменьшается под высоту кадра, остальные не меняются', () => {
    for (const [width, height] of [
        [200, 3000],
        [1080, 2340],
    ] as const) {
        const file = { width, height }
        const look = fitHeight(picture, pictureBox(picture, canvas, file), canvas)
        const { position, size } = pictureBox(look, canvas, file)

        assert.ok(position[1] > 0 && position[1] + size[1] < canvas[1])
        assert.ok(Math.abs(size[1] / size[0] - height / width) < 0.2)
        assert.equal(resizeLook(look, { x: 0, y: 0 }, canvas).w, look.w)
    }
    assert.equal(fitHeight(picture, pictureBox(picture, canvas, { width: 400, height: 400 }), canvas), picture)
})

test('замена на картинку той же формы не двигает элемент за краем кадра, более высокая подгоняется', () => {
    const look = { ...picture, y: 70, w: 90 }
    const old = pictureBox(look, canvas, { width: 1000, height: 1000 })
    const same = pictureBox(look, canvas, { width: 500, height: 500 })
    const taller = pictureBox(look, canvas, { width: 500, height: 900 })

    assert.equal(fitHeight(look, same, canvas, old.size[1]), look)
    assert.notEqual(fitHeight(look, taller, canvas, old.size[1]), look)
})
