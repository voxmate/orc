import {DriverErrorCode, IChatOptions, IDriverChatMessage, voxmate} from "@voxmate/voxmate";

import type {TokenStream} from "./orc";

export type {IChatOptions, IDriverChatMessage, DriverErrorCode};

const DRIVER_ERROR_CODES: Record<DriverErrorCode, true> = {
    "credits": true, "limit": true, "busy": true, "offline": true, "signed-out": true, "too-long": true, "unavailable": true,
    "invalid": true, "no_provider": true, "driver_failed": true, "cancelled": true,
};

export function driverErrorCode(e: unknown): DriverErrorCode | null {
    const code = (e as {code?: unknown} | null)?.code;
    return typeof code === "string" && Object.prototype.hasOwnProperty.call(DRIVER_ERROR_CODES, code) ? code as DriverErrorCode : null;
}

// voxmate.agent.chat() as a TokenStream, ready to feed the streaming say:
//
//   await this.say(chatTokens([{role: "user", content: prompt}]));
//
// The stream stays lazy (the driver call dispatches on the first pull), and cancellation
// composes end-to-end: a barge-in unwinds the streaming say, say calls the iterator's
// return(), and that aborts the driver call cross-VM — the engine closes the driver's
// per-call scope, unwinding its in-flight work.
export function chatTokens(messages: IDriverChatMessage[], options?: IChatOptions): TokenStream {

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
