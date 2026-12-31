import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { airPicture, ATTEMPT_MS, FRAME_HOLD_MS, pictureNote, RETRY_MS } from '../airPicture.ts'

function watched(context: TestContext) {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const seen = { reopened: 0, late: 0, arriving: false }
    const picture = airPicture({
        reopen: () => seen.reopened++,
        late: () => seen.late++,
        arriving: () => seen.arriving,
    })

    return { seen, picture, wait: (ms: number) => context.mock.timers.tick(ms) }
}

test('a picture that goes on again in time neither reopens the stream nor shows the card', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    wait(RETRY_MS - 1)
    picture.play()
    wait(60_000)
    assert.deepEqual([seen.reopened, seen.late], [0, 0])
})

test('the card is due once after the frame has been held, however often the stop is reported', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    wait(FRAME_HOLD_MS - 1)
    picture.stop()
    picture.fail()
    assert.equal(seen.late, 0)
    wait(1)
    assert.equal(seen.late, 1)
    wait(60_000)
    assert.equal(seen.late, 1)
})

test('failing attempts follow one another at the retry pace without piling up', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    wait(RETRY_MS)
    assert.equal(seen.reopened, 1)
    for (let count = 2; count <= 20; count++) {
        picture.fail()
        picture.fail()
        wait(RETRY_MS)
        assert.equal(seen.reopened, count)
    }
})

test('a silent attempt gets time to load before the next one', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    wait(RETRY_MS)
    wait(ATTEMPT_MS - 1)
    assert.equal(seen.reopened, 1)
    wait(1)
    assert.equal(seen.reopened, 2)
})

test('the returned connection reopens a standing stream at once, but not a playing or arriving one', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    wait(60_000)
    picture.retryNow()
    wait(0)
    assert.equal(seen.reopened, 0)

    picture.stop()
    picture.retryNow()
    wait(0)
    assert.equal(seen.reopened, 1)
    // Браузер и поток состояния сообщают о связи почти одновременно, а данные к новому потоку уже идут.
    picture.retryNow()
    seen.arriving = true
    wait(ATTEMPT_MS - 1)
    assert.equal(seen.reopened, 1)
})

test('data that never turns into a picture does not hold the stream forever', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    wait(RETRY_MS)
    seen.arriving = true
    wait(ATTEMPT_MS)
    assert.equal(seen.reopened, 2)
})

test('a closed screen leaves nothing running, a reopened tab counts from the start', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.stop()
    picture.cancel()
    wait(60_000)
    assert.deepEqual([seen.reopened, seen.late], [0, 0])
    picture.resume()
    wait(FRAME_HOLD_MS - 1)
    assert.equal(seen.late, 0)
    wait(1)
    assert.equal(seen.late, 1)
})

test('a closed screen never opens the stream again, whatever is reported later', (context) => {
    const { seen, picture, wait } = watched(context)

    picture.play()
    picture.dispose()
    picture.stop()
    picture.fail()
    picture.retryNow()
    picture.resume()
    wait(10 * 60_000)
    assert.deepEqual([seen.reopened, seen.late], [0, 0])
})

test('a missing picture is explained by the link or by the preview, and only when it lasts', () => {
    const lasting = { online: true, running: true, late: true }

    assert.equal(pictureNote(lasting), 'Превью задерживается, эфир идёт')
    assert.equal(pictureNote({ ...lasting, online: false }), 'Нет связи с сервером')
    // Сервер не ответил ни разу: идёт ли эфир, неизвестно.
    assert.equal(pictureNote({ online: false, running: null, late: true }), 'Нет связи с сервером')
    assert.equal(pictureNote({ ...lasting, late: false }), '')
    assert.equal(pictureNote({ ...lasting, running: false }), '')
})
