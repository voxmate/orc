import {DriverErrorCode, IDriverChatMessage, voxmate} from "@voxmate/voxmate";

import type {TokenStream} from "./orc";

export type {IDriverChatMessage, DriverErrorCode};

export type ChatOptions = Record<string, unknown>;

// The feature-detectable code carried by driver-stream errors, or null for anything else.
// `if (driverErrorCode(e) === "no_provider")` is the supported way to detect "no llm driver
// enabled" and fall back, per the drivers design.
export function driverErrorCode(e: unknown): DriverErrorCode | null {
    const code = (e as {code?: unknown} | null)?.code;
    if (code === "no_provider" || code === "driver_failed" || code === "cancelled")
        return code;
    return null;
}

// voxmate.agent.chat() as a TokenStream, ready to feed the streaming say:
//
//   await this.say(chatTokens([{role: "user", content: prompt}]));
//
// The stream stays lazy (the driver call dispatches on the first pull), and cancellation
// composes end-to-end: a barge-in unwinds the streaming say, say calls the iterator's
// return(), and that aborts the driver call cross-VM — the engine closes the driver's
// per-call scope, unwinding its in-flight work.
export function chatTokens(messages: IDriverChatMessage[], options?: ChatOptions): TokenStream {

    let inner: AsyncIterator<string> | null = null;

    const stream: AsyncIterableIterator<string> = {
        [Symbol.asyncIterator]() {
            return stream;
        },
        next() {
            inner = inner ?? voxmate.agent.chat(messages, options)[Symbol.asyncIterator]();
            return inner.next();
        },
        return(value?: unknown) {
            const opened = inner;
            inner = null;
            if (opened?.return)
                return opened.return(value) as Promise<IteratorResult<string>>;
            return Promise.resolve({value: undefined, done: true} as IteratorReturnResult<undefined>);
        },
    };

    return stream;
}
