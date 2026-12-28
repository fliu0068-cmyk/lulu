/** Bound a provider even if it ignores cancellation. Do not start a provider after abort. */
export async function bounded<T>(
  request: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  let rejectAbort: () => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(Error("cancelled"));
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    const result = await Promise.race([request(signal), interrupted]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", rejectAbort);
  }
}
