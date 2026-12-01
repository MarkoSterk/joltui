/** Normal end-of-lifetime cancellation, not an application failure. */
export class ElementDisconnectedError extends Error {
    tagName: string;
    constructor(tagName: string) {
        super(`Element <${tagName}> disconnected before its operation completed.`);
        this.tagName = tagName;
        this.name = "ElementDisconnectedError";
    }
}

/** The application handled an invalid fragment; no markup may be committed. */
export class ServerComponentResponseCancelledError extends Error {
    constructor(cause: Error) {
        super("Server component response was handled without rendering.", { cause });
        this.name = "ServerComponentResponseCancelledError";
    }
}

export function isElementCancellation(error: unknown): boolean {
    const visited = new Set<Error>();
    while (error instanceof Error && !visited.has(error)) {
        if (error instanceof ElementDisconnectedError ||
            error instanceof ServerComponentResponseCancelledError) return true;
        visited.add(error);
        error = error.cause;
    }
    return false;
}

/** Cancel this consumer's wait without cancelling shared underlying work. */
export function awaitWithSignal<T>(
    work: PromiseLike<T>,
    signal: AbortSignal,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(signal.reason);
        if (signal.aborted) {
            reject(signal.reason);
        } else {
            signal.addEventListener("abort", onAbort, { once: true });
        }
        // Always observe work, including when the signal was already aborted.
        Promise.resolve(work).then(resolve, reject).finally(() => {
            signal.removeEventListener("abort", onAbort);
        });
    });
}
