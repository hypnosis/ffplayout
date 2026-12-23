import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clipCount } from '../format.ts'

test('clip counts are declined in Russian', () => {
    assert.deepEqual([1, 3, 12, 21].map(clipCount), ['1 ролик', '3 ролика', '12 роликов', '21 ролик'])
})
