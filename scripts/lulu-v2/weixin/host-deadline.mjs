// Ending a socket does not settle every outstanding RPC. Stop waiting even
// if the host never replies, and close a connection that arrives too late.
export function hostDeadline(timeoutMs, parent) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const signal = parent
		? AbortSignal.any([parent, controller.signal])
		: controller.signal;
	const end = Promise.withResolvers();
	const abort = () => end.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	let client,
		closed = false;
	return {
		signal,
		async open(connect, path) {
			signal.throwIfAborted();
			return Promise.race([
				Promise.resolve(connect(path)).then((connection) => {
					if (closed) {
						connection.close();
						throw Error("closed");
					}
					client = connection;
					signal.throwIfAborted();
					return client;
				}),
				end.promise,
			]);
		},
		call(method, ...args) {
			signal.throwIfAborted();
			return Promise.race([client.host[method](...args), end.promise]);
		},
		close() {
			closed = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			client?.close();
		},
	};
}
