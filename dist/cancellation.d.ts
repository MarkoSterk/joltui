/** Normal end-of-lifetime cancellation, not an application failure. */
export declare class ElementDisconnectedError extends Error {
    tagName: string;
    constructor(tagName: string);
}
/** The application handled an invalid fragment; no markup may be committed. */
export declare class ServerComponentResponseCancelledError extends Error {
    constructor(cause: Error);
}
export declare function isElementCancellation(error: unknown): boolean;
/** Cancel this consumer's wait without cancelling shared underlying work. */
export declare function awaitWithSignal<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T>;
//# sourceMappingURL=cancellation.d.ts.map