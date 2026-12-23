import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    addOutput,
    allOutputs,
    brokenOutputs,
    editOutput,
    failureText,
    formProblems,
    holdAfterAttempt,
    holdStartedOver,
    joinUrl,
    keepReasons,
    outputItems,
    removeOutput,
    splitFullAddress,
    splitUrl,
    switchOffBroken,
} from '../outputs.ts'
import type { ChannelConfig, OutputConfig, OutputRow } from '../types.ts'

const output = (patch: Partial<OutputConfig>) =>
    ({
        mode: 'stream',
        enabled: true,
        encoding_source_id: null,
        stream_url: 'rtmp://host/live/key',
        width: 1280,
        ...patch,
    }) as OutputConfig
const config = (...outputs: OutputConfig[]) =>
    ({ output: outputs[0], outputs: outputs.slice(1), recording: {} }) as unknown as ChannelConfig
const main = output({ id: 1 })
const preview = output({ id: 4, mode: 'hls', encoding_source_id: 1, width: 640 })

test('a new connection reuses the picture that is already encoded', () => {
    const added = allOutputs(
        addOutput(config(main, preview), { label: ' ВК ', server: 'rtmp://vk/app/', key: 'k' }),
    )[2]!

    assert.deepEqual(
        [added.id, added.label, added.stream_url, added.encoding_source_id, added.share_encoding, added.width],
        [0, 'ВК', 'rtmp://vk/app/k', 1, true, 1280],
    )
})

test('switching off the first connection keeps an enabled one in front', () => {
    const changed = editOutput(config(main, preview), 1, { enabled: false })

    assert.equal(changed.output.id, 4)
    assert.equal(changed.output.encoding_source_id, 1)
    assert.equal(changed.outputs[0]!.enabled, false)
})

test('removing the encoding connection hands encoding over to another stream', () => {
    const second = output({ id: 7, encoding_source_id: 1, width: 640 })
    const rest = allOutputs(removeOutput(config(main, preview, second), 1))

    assert.deepEqual(
        rest.map(({ id, encoding_source_id, width }) => [id, encoding_source_id, width]),
        [
            [4, 7, 640],
            [7, null, 1280],
        ],
    )
})

const form = { label: 'ВК', server: 'rtmp://vk/app', key: 'k' }

test('removing the last connection leaves the preview encoding, and a new one takes the picture from it', () => {
    const hls = output({
        ...preview,
        hls_playlist_name: 'live',
        hls_variants: ['small:320x180:600k'],
        muxer_options: { hls_segment_type: 'fmp4' },
    })
    const alone = removeOutput(config(main, hls), 1)

    assert.deepEqual(
        allOutputs(alone).map((item) => [item.id, item.encoding_source_id, item.width, item.hls_variants]),
        [[4, null, 1280, []]],
    )
    const created = allOutputs(addOutput(alone, form))[1]!
    assert.deepEqual(
        [created.mode, created.encoding_source_id, created.encoding_variant, created.width, created.muxer_options],
        ['stream', 4, 'live', 1280, {}],
    )
})

test('without a preview the last connection is replaced by one, so the next can be added', () => {
    const alone = removeOutput(config(main), 1)

    assert.deepEqual(
        allOutputs(alone).map((item) => [item.id, item.mode, item.enabled, item.stream_url, item.encoding_source_id]),
        [[0, 'hls', true, '', null]],
    )
})

test('the server switches the first output on, so a switched off connection never stays first', () => {
    const second = output({ id: 7, enabled: false, encoding_source_id: 1 })
    const cases = [
        editOutput(config(main), 1, { enabled: false }),
        editOutput(config(main, { ...preview, enabled: false }), 1, { enabled: false }),
        removeOutput(config(main, second), 1),
    ]

    for (const changed of cases) {
        assert.deepEqual([changed.output.mode, changed.output.enabled], ['hls', true])
        assert.ok(changed.outputs.every((item) => !item.enabled))
    }
    assert.equal(cases[2]!.output.encoding_source_id, 7)
})

test('a connection can be added switched off and does not come to the front', () => {
    const added = addOutput(config(main, preview), form, false)

    assert.equal(added.output.id, 1)
    assert.equal(added.outputs[1]!.enabled, false)
})

test('an address is split into a server and a key and joined back', () => {
    assert.deepEqual(splitUrl('rtmp://host:1935/live/abc'), { server: 'rtmp://host:1935/live', key: 'abc' })
    assert.deepEqual(splitUrl('rtmp://host'), { server: 'rtmp://host', key: '' })
    assert.equal(joinUrl({ server: 'rtmp://host/live/ ', key: ' abc ' }), 'rtmp://host/live/abc')
})

test('only configured streams are listed and a reconnect counts as a failure', () => {
    const row = (patch: Partial<OutputRow>) =>
        ({
            id: 1,
            label: 'ВК',
            active: true,
            configured: true,
            name: 'stream',
            stream_url: 'rtmp://a/b/c',
            ...patch,
        }) as OutputRow
    const rows = [
        row({ runtime_status: 'running' }),
        row({ runtime_status: 'starting' }),
        row({ runtime_status: 'retrying', runtime_error: 'refused' }),
        row({ active: false }),
        row({ active: false, runtime_status: 'running' }),
        row({ configured: false }),
        row({ name: 'hls' }),
    ]

    assert.deepEqual(
        outputItems(rows, true).map((item) => item.state),
        ['ok', 'connecting', 'error', 'off', 'connecting'],
    )
    assert.equal(outputItems(rows, false)[0]!.state, 'ready')
})

test('no more than seven connections fit next to the preview', () => {
    const seven = Array.from({ length: 7 }, (_, index) => output({ id: index + 10 }))

    assert.throws(() => addOutput(config(preview, ...seven), { label: 'ВК', server: 'rtmp://vk/app', key: 'k' }))
})

test('the list keeps its order when the server moves an enabled connection to the front', () => {
    const row = (id: number) =>
        ({ id, label: '', active: true, configured: true, name: 'stream', stream_url: '' }) as OutputRow

    assert.deepEqual(
        outputItems([row(7), row(1)], true).map((item) => item.id),
        [1, 7],
    )
})

test('a pasted address is split only when it carries a key', () => {
    assert.deepEqual(splitFullAddress(' rtmp://host/live/abc?a=1\n'), { server: 'rtmp://host/live', key: 'abc?a=1' })
    for (const text of ['rtmp://host/live', 'rtmp://host/live/', 'https://host/live/abc', 'abc']) {
        assert.equal(splitFullAddress(text), null, text)
    }
})

test('a connection form reports empty fields and a key that is already used', () => {
    assert.deepEqual(Object.keys(formProblems({ label: ' ', server: 'host', key: '' }, [])), ['label', 'server', 'key'])
    const form = { label: 'ВК', server: 'rtmp://host/live', key: 'abc' }

    assert.deepEqual(formProblems(form, ['rtmp://host/live/other']), {})
    assert.ok(formProblems(form, ['rtmp://host/live/abc']).key)
})

test('a failure is explained without the address and the key', () => {
    const url = 'rtmp://host/live/secret'

    assert.match(failureText(`${url}: Connection refused`, url), /не отвечает/)
    assert.doesNotMatch(failureText(`open ${url} failed`, url), /secret/)
})

test('a rejected stream names VK only for a VK address', () => {
    const error = 'Server error: Failed to publish'
    const tail = 'не принимает поток: трансляция завершена или ключ занят'

    assert.equal(failureText(error, 'rtmp://ovsu.okcdn.ru/input/key'), `ВК ${tail}`)
    assert.equal(failureText(error, 'rtmp://live.vkvideo.ru/input/key'), `ВК ${tail}`)
    assert.equal(failureText(error, 'rtmp://myvk.com.example/input/key'), `Сервер ${tail}`)
})

const failed = (patch: Partial<OutputRow> = {}) =>
    ({
        id: 7,
        label: 'ВК',
        active: true,
        configured: true,
        name: 'stream',
        stream_url: 'rtmp://host/live/key',
        runtime_status: 'failed',
        runtime_retryable: true,
        ...patch,
    }) as OutputRow
const ids = (rows: OutputRow[]) => rows.map(({ id }) => id)

test('only a connection the server gave up on is switched off, never the preview or a broadcast failure', () => {
    const rows = [
        failed(),
        failed({ id: 1, runtime_status: 'retrying', runtime_retryable: false }),
        failed({ id: 2, runtime_status: 'starting' }),
        failed({ id: 3, active: false }),
        failed({ id: 4, name: 'hls' }),
        failed({ id: 5, configured: false }),
        // Сбой общего кодировщика сервер отмечает сразу у всех выходов.
        failed({ id: 6, runtime_retryable: false }),
        failed({ id: 9, runtime_status: 'running' }),
    ]

    assert.deepEqual(ids(brokenOutputs(rows, {}, 0)), [7])
})

test('when every connection is down nothing is switched off: the server itself is offline', () => {
    const second = (status: OutputRow['runtime_status']) => failed({ id: 8, runtime_status: status })

    assert.deepEqual(ids(brokenOutputs([failed(), second('failed')], {}, 0)), [])
    assert.deepEqual(ids(brokenOutputs([failed(), second('retrying')], {}, 0)), [])
    assert.deepEqual(ids(brokenOutputs([failed(), second('running')], {}, 0)), [7])
    assert.deepEqual(ids(brokenOutputs([failed(), failed({ id: 8, active: false })], {}, 0)), [7])
})

test('an old failure does not count after switching on or changing the address', () => {
    const changes = [
        [failed({ active: false }), failed()],
        [failed({ stream_url: 'rtmp://host/live/old' }), failed()],
    ]
    for (const [before, after] of changes) {
        const holds = holdStartedOver({}, [before!], [after!], 1000)

        assert.deepEqual(ids(brokenOutputs([after!], holds, 180_999)), [])
        assert.deepEqual(ids(brokenOutputs([after!], holds, 181_000)), [7])
    }
    assert.deepEqual(holdStartedOver({}, [failed({ runtime_status: 'retrying' })], [failed()], 1000), {})
})

test('a failed write is repeated only after a pause, other connections do not wait', () => {
    const rows = [failed(), failed({ id: 8 }), failed({ id: 9, runtime_status: 'running' })]
    const holds = holdAfterAttempt({}, 7, 0)

    assert.deepEqual(ids(brokenOutputs(rows, holds, 29_999)), [8])
    assert.deepEqual(ids(brokenOutputs(rows, holds, 30_000)), [7, 8])
})

test('a connection that was removed, switched off or corrected meanwhile is left alone', () => {
    const broken = output({ id: 7, encoding_source_id: 1 })
    const off = switchOffBroken(config(main, preview, broken), failed())

    assert.deepEqual(
        allOutputs(off).map(({ id, enabled }) => [id, enabled]),
        [
            [1, true],
            [4, true],
            [7, false],
        ],
    )
    for (const now of [
        config(main, preview),
        config(main, { ...broken, enabled: false }),
        config(main, { ...broken, stream_url: 'rtmp://host/live/new' }),
        config(main, { ...broken, mode: 'hls' }),
    ]) {
        assert.throws(() => switchOffBroken(now, failed()))
    }
})

test('the last enabled connection is switched off too and the preview goes on', () => {
    const only = switchOffBroken(config(output({ id: 7 })), failed())

    assert.deepEqual([only.output.mode, only.output.enabled, only.outputs[0]!.enabled], ['hls', true, false])
})

test('the reason stays until the connection is switched on, changed or removed', () => {
    const reasons = { 7: 'Сервер не отвечает' }
    const off = failed({ active: false })

    assert.deepEqual(keepReasons(reasons, null, [off]), reasons)
    assert.deepEqual(keepReasons(reasons, [failed()], [off]), reasons)
    // Второе окно ещё видит подключение включённым, а причина уже записана.
    assert.deepEqual(keepReasons(reasons, [failed()], [failed()]), reasons)
    for (const [before, after] of [
        [[off], [failed()]],
        [null, [failed()]],
        [[off], [failed({ active: false, stream_url: 'rtmp://host/live/new' })]],
        [[off], [failed({ active: false, configured: false })]],
        [[off], []],
    ] as [OutputRow[] | null, OutputRow[]][]) {
        assert.deepEqual(keepReasons(reasons, before, after), {})
    }
})
