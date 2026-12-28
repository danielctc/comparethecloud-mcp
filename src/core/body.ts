import { Effect, Schema } from 'effect';

const decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

export class BodyUnreadable extends Schema.TaggedError<BodyUnreadable>()('BodyUnreadable', {}) {}
export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()('BodyTooLarge', {}) {}
/** Decode UTF-8 bytes with the shared decoder so metering and transport see the same text. */
export const decodeUtf8 = (bytes: Uint8Array): string => (bytes.byteLength === 0 ? '' : decoder.decode(bytes));
/** Read raw body bytes up to a byte cap, so a chunked body without Content-Length is bounded as well. Past
 *  the cap the stream is cancelled rather than drained. */
export const readBytesUpTo = Effect.fn('readBytesUpTo')(function* (
  body: ReadableStream<Uint8Array> | null, max: number,
): Effect.fn.Return<Uint8Array, BodyUnreadable | BodyTooLarge> {
  const reader = body?.getReader();
  if (!reader) return EMPTY_BYTES;
  // Not awaited: cancelling one branch of a tee (a cloned request) settles only once the other branch is
  // cancelled too, which would hang the caller.
  const cancel = Effect.sync(() => { void reader.cancel().catch(() => undefined); });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // A read cut short (the upload deadline) cancels the stream rather than leaving it open.
    const { done, value } = yield* Effect.tryPromise({ try: () => reader.read(), catch: () => new BodyUnreadable({}) }).pipe(
      Effect.onInterrupt(() => cancel),
    );
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      yield* cancel;
      return yield* new BodyTooLarge({});
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return EMPTY_BYTES;
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
});
/** Read a body up to a byte cap, so a chunked body without Content-Length is bounded as well. Past the cap
 *  the stream is cancelled rather than drained. */
export const readUpTo = Effect.fn('readUpTo')(function* (
  body: ReadableStream<Uint8Array> | null, max: number,
): Effect.fn.Return<string, BodyUnreadable | BodyTooLarge> {
  return decodeUtf8(yield* readBytesUpTo(body, max));
});
