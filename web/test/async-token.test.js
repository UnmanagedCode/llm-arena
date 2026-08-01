const { test } = require('node:test')
const assert = require('node:assert')
const { createLatest, createHistoryDetailState } = require('../public/async-token')

test('latest async token rejects stale selections', () => {
  const selection = createLatest()
  const first = selection.next()
  const second = selection.next()

  assert.equal(selection.isCurrent(first), false)
  assert.equal(selection.isCurrent(second), true)
})

test('replay launch does not invalidate in-flight detail loading', () => {
  const state = createHistoryDetailState()
  const detail = state.beginDetail()

  // Replay rows are rendered before transcript/latest-source requests resolve.
  const replay = state.beginReplay()
  assert.equal(replay.detailToken, detail.detailToken)
  assert.equal(state.isDetailCurrent(detail.detailToken), true)
  assert.equal(state.isReplayCurrent(detail.replayToken), false)
  assert.equal(state.isReplayCurrent(replay.replayToken), true)

  // Opening another run invalidates both the old detail load and its viewer.
  state.beginDetail()
  assert.equal(state.isDetailCurrent(detail.detailToken), false)
  assert.equal(state.isReplayCurrent(replay.replayToken), false)
})
