/**
 * Client-side idempotency tokens.
 *
 * A double-tapped submit button or a retried request must not create two
 * transactions or move a balance twice. The token is generated once per user
 * intent, before the request is sent, so a retry reuses the same token and the
 * server replays the original result instead of running the write again.
 *
 * `crypto.randomUUID` is available in every browser this app supports and in
 * Node 19+, so there is no fallback path to keep alive.
 */
export const newIdempotencyKey = (): string => crypto.randomUUID();

/**
 * Wraps a mutation so every attempt shares one token for the lifetime of the
 * callback. Call it once per user action, not once per render:
 *
 *   const submit = withIdempotencyKey(async (input, key) => create(input, key));
 *   await submit(input);   // retry reuses the same key
 */
export const withIdempotencyKey = <Args extends unknown[], Result>(
  fn: (key: string, ...args: Args) => Promise<Result>
) => {
  const key = newIdempotencyKey();
  return (...args: Args) => fn(key, ...args);
};
