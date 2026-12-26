import {beforeEach, describe, expect, test, vi} from "vitest";

// chatTokens rides on the engine-provided voxmate.agent.chat iterable; the stub must be on
// the global BEFORE @voxmate/voxmate is imported, since its `voxmate` binding captures
// global["voxmate"] at module load — vi.hoisted runs ahead of the hoisted imports.
const hoisted = vi.hoisted(() => {
    const voxmate = {agent: {chat: undefined as unknown}};
    (globalThis as Record<string, unknown>)["voxmate"] = voxmate;
    return {voxmate};
});

import {chatTokens, driverErrorCode} from "./agent";

type StubStream = AsyncIterableIterator<string> & {cancelled: boolean};

function stubStream(tokens: string[]): StubStream {
    let index = 0;
    const stream: StubStream = {
        cancelled: false,
        [Symbol.asyncIterator]() {
            return stream;
        },
        next() {
            if (stream.cancelled || index >= tokens.length)
                return Promise.resolve({value: undefined, done: true as const});
            return Promise.resolve({value: tokens[index++], done: false as const});
        },
        return(value?: unknown) {
            stream.cancelled = true;
            return Promise.resolve({value, done: true} as IteratorReturnResult<undefined>);
        },
    };
    return stream;
}

let lastStream: StubStream | null = null;
const chat = vi.fn((_messages: unknown, _opts?: unknown) => {
    lastStream = stubStream(["Hello ", "there ", "friend."]);
    return lastStream;
});

beforeEach(() => {
    hoisted.voxmate.agent.chat = chat;
    chat.mockClear();
    lastStream = null;
});

describe("chatTokens", () => {

    test("streams the underlying chat tokens in order", async () => {
        const heard: string[] = [];
        for await (const token of chatTokens([{role: "user", content: "hi"}]))
            heard.push(token);
        expect(heard).toEqual(["Hello ", "there ", "friend."]);
        expect(chat).toHaveBeenCalledTimes(1);
    });

    test("hands on the mode and the length that the voxlet wants", async () => {
        const messages = [{role: "user" as const, content: "hi"}];
        await chatTokens(messages, {mode: "fast", maxTokens: 200}).next();
        expect(chat).toHaveBeenCalledWith(messages, {mode: "fast", maxTokens: 200});
    });

    test("is lazy: never dispatches if never pulled", () => {
        chatTokens([{role: "user", content: "hi"}]);
        expect(chat).not.toHaveBeenCalled();
    });

    test("return() before the first pull never opens the call", async () => {
        const stream = chatTokens([{role: "user", content: "hi"}]);
        await stream.return!();
        expect(chat).not.toHaveBeenCalled();
    });

    test("return() mid-stream cancels the underlying call (the barge chain)", async () => {
        const stream = chatTokens([{role: "user", content: "hi"}]);
        const first = await stream.next();
        expect(first).toEqual({value: "Hello ", done: false});
        await stream.return!();
        expect(lastStream!.cancelled).toBe(true);
    });
});

describe("driverErrorCode", () => {

    test("detects the typed codes", () => {
        for (const code of ["credits", "limit", "busy", "offline", "signed-out", "too-long", "unavailable", "invalid", "no_provider", "driver_failed", "cancelled"] as const) {
            const err = Object.assign(new Error(code), {code});
            expect(driverErrorCode(err)).toBe(code);
        }
    });

    test("returns null for everything else", () => {
        expect(driverErrorCode(new Error("boom"))).toBeNull();
        expect(driverErrorCode(Object.assign(new Error("x"), {code: "other"}))).toBeNull();
        expect(driverErrorCode(Object.assign(new Error("x"), {code: "toString"}))).toBeNull();
        expect(driverErrorCode(null)).toBeNull();
        expect(driverErrorCode("cancelled")).toBeNull();
    });
});
