/** Manually release a single synthetic provider response in deterministic race tests. */
export function deferredProvider<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
