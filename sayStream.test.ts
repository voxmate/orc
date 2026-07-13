import {describe, expect, test} from "vitest";
import {segmentClauses, STREAM_SEGMENT_MAX_CHARS} from "./sayStream";

// Feeds `text` in arbitrarily-sized chunks (simulating token arrival) and collects the clauses
// flushed mid-stream plus the final tail, exactly as sayStream drives it.
function stream(text: string, chunk: number, maxChars: number = STREAM_SEGMENT_MAX_CHARS): string[] {
    const clauses: string[] = [];
    let buffer = "";
    for (let i = 0; i < text.length; i += chunk) {
        buffer += text.slice(i, i + chunk);
        const seg = segmentClauses(buffer, maxChars);
        clauses.push(...seg.clauses);
        buffer = seg.rest;
    }
    const tail = buffer.trim();
    if (tail.length > 0)
        clauses.push(tail);
    return clauses;
}

describe("segmentClauses — sentence boundaries", () => {

    test("splits at each sentence terminator once whitespace follows", () => {
        const {clauses, rest} = segmentClauses("Hello there. How are you? ");
        expect(clauses).toEqual(["Hello there.", "How are you?"]);
        expect(rest).toBe("");
    });

    test("holds a terminator with no following whitespace as incomplete", () => {
        const {clauses, rest} = segmentClauses("Hello there.");
        expect(clauses).toEqual([]);
        expect(rest).toBe("Hello there.");
    });

    test("keeps a non-terminated tail for the caller to flush", () => {
        const {clauses, rest} = segmentClauses("Done here. Almost");
        expect(clauses).toEqual(["Done here."]);
        expect(rest).toBe("Almost");
    });

    test("collapses runs of terminators", () => {
        const {clauses} = segmentClauses("Wait?! Really. ");
        expect(clauses).toEqual(["Wait?!", "Really."]);
    });
});

describe("segmentClauses — length cap fallback", () => {

    test("flushes at a clause delimiter when no sentence boundary and over the cap", () => {
        const {clauses, rest} = segmentClauses("aaaa, bbbb cccc", 6);
        expect(clauses[0]).toBe("aaaa,");
        expect(rest).toBe("cccc");
    });

    test("falls back to the last space when no clause delimiter fits", () => {
        const {clauses} = segmentClauses("aaaa bbbb cccc", 6);
        expect(clauses[0]).toBe("aaaa");
    });

    test("hard-cuts an unbroken run longer than the cap", () => {
        const {clauses} = segmentClauses("aaaaaaaaaa", 4);
        expect(clauses[0]).toBe("aaaa");
    });

    test("never emits a clause longer than the cap on overflow", () => {
        const {clauses} = segmentClauses("one two three four five six seven eight nine ten", 12);
        for (const c of clauses)
            expect(c.length).toBeLessThanOrEqual(12);
    });
});

describe("segmentClauses — streaming (chunked arrival)", () => {

    const text = "Hello there friend. How are you today? Almost done here";
    const expected = ["Hello there friend.", "How are you today?", "Almost done here"];

    test("clause grouping is stable regardless of chunk size", () => {
        for (const chunk of [1, 2, 3, 5, 7, 11, 100])
            expect(stream(text, chunk)).toEqual(expected);
    });

    test("per-character arrival never degrades into per-character says", () => {
        const clauses = stream(text, 1);
        expect(clauses).toEqual(expected);
        expect(clauses.every(c => c.length > 1)).toBe(true);
    });
});
