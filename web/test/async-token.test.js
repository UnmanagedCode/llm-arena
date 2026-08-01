const { test } = require('node:test')
const assert = require('node:assert')
const { createLatest } = require('../public/async-token')

test('latest async token rejects stale detail and replay selections', () => {
  const detail = createLatest()
  const replay = createLatest()
  const firstDetail = detail.next()
  const firstReplay = replay.next()

  const secondDetail = detail.next()
  const secondReplay = replay.next()

  assert.equal(detail.isCurrent(firstDetail), false)
  assert.equal(replay.isCurrent(firstReplay), false)
  assert.equal(detail.isCurrent(secondDetail), true)
  assert.equal(replay.isCurrent(secondReplay), true)
})
