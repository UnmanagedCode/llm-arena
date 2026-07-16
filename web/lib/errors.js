// Small typed error so lib functions can signal an HTTP status; the express
// error handler (server.js) maps it to a response. Fail loudly with context.
class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}
module.exports = { HttpError }
