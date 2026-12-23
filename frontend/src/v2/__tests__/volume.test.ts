import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bytesText } from '../bytes.ts'
import { snapVolume } from '../volume.ts'

test('the slider sticks to silence and to the normal level only', () => {
    assert.deepEqual([0, 4, 5, 95, 96, 104, 105, 150].map(snapVolume), [0, 0, 5, 95, 100, 100, 105, 150])
})

test('small sizes are written in megabytes', () => {
    assert.equal(bytesText(0), '0 МБ')
    assert.equal(bytesText(1000), '1 МБ')
    assert.equal(bytesText(340 * 1024 ** 2), '340 МБ')
    assert.equal(bytesText(3.1 * 1024 ** 3), '3,1 ГБ')
})
