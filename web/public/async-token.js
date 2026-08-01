(function exposeAsyncToken(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.asyncToken = api
})(typeof globalThis === 'undefined' ? this : globalThis, function createApi() {
  function createLatest() {
    let latest = 0
    return {
      next() { latest += 1; return latest },
      isCurrent(token) { return token === latest },
    }
  }

  return { createLatest }
})
