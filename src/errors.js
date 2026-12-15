/** An error whose message is safe to show the caller. */
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
