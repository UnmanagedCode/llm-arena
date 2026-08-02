(function exposeAsyncToken(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.asyncToken = api
})(typeof globalThis === 'undefined' ? this : globalThis, function createApi() {
  function createLatest() {
    let latest = 0
    return {
      next() { latest += 1; return latest },
      current() { return latest },
      isCurrent(token) { return token === latest },
    }
  }

  // Detail requests and replay launches overlap: a replay must not cancel the
  // transcript/latest-source load already underway for the same detail view.
  function createHistoryDetailState() {
    const details = createLatest()
    const replays = createLatest()
    return {
      beginDetail() { return { detailToken: details.next(), replayToken: replays.next() } },
      beginReplay() { return { detailToken: details.current(), replayToken: replays.next() } },
      invalidate() { details.next(); replays.next() },
      isDetailCurrent(token) { return details.isCurrent(token) },
      isReplayCurrent(token) { return replays.isCurrent(token) },
    }
  }

  return { createLatest, createHistoryDetailState }
})
