// Incremental clause segmentation for streaming say (`this.say(asyncIterable)`).
//
// Mirrors the CONTRACT of the engine's TextUtility.splitIntoSentencesOrFragment: prefer
// sentence boundaries (. ! ?), fall back to clause delimiters (, ; :) and finally a hard
// length cap. It runs incrementally over a growing token buffer, so a boundary is only
// "confident" once its trailing whitespace has arrived — mid-token punctuation without a
// following space is held until more text lands. The engine re-fragments (and breaks up
// over-long words) each clause we hand it, so this only decides WHEN to flush a member say,
// never the final TTS-level shaping. Sentence detection here is a pragmatic regex rather than
// the engine's NLP model, so abbreviations ("Dr.") can over-split; that is acceptable for TTS
// (still clause-shaped, never per-token) and documented in the feat.

export const STREAM_SEGMENT_MAX_CHARS = 200;

// A sentence terminator is only a flush point once whitespace follows it in the buffer — that
// is the signal the sentence has actually ended rather than sitting mid-word ("3.14", "Dr.").
const SENTENCE_BOUNDARY = /[.!?]+(?=\s)/;
const CLAUSE_BOUNDARY = /[,;:](?=\s)/g;

function overflowCut(window: string): number {
    let cut = -1;
    let match: RegExpExecArray | null;
    CLAUSE_BOUNDARY.lastIndex = 0;
    while ((match = CLAUSE_BOUNDARY.exec(window)) !== null)
        cut = match.index + 1;
    if (cut <= 0)
        cut = window.lastIndexOf(" ");
    if (cut <= 0)
        cut = window.length;
    return cut;
}

function nextClause(buffer: string, maxChars: number): {clause: string; rest: string} | null {
    const sentence = SENTENCE_BOUNDARY.exec(buffer);
    if (sentence) {
        const end = sentence.index + sentence[0].length;
        return {clause: buffer.slice(0, end).trim(), rest: buffer.slice(end).trimStart()};
    }
    if (buffer.length >= maxChars) {
        const cut = overflowCut(buffer.slice(0, maxChars));
        return {clause: buffer.slice(0, cut).trim(), rest: buffer.slice(cut).trimStart()};
    }
    return null;
}

// Drains every complete clause from the front of `buffer`, returning the flushable clauses and
// the still-incomplete tail to carry into the next token. The tail is flushed by the caller
// (as one final clause) when the stream ends.
export function segmentClauses(buffer: string, maxChars: number = STREAM_SEGMENT_MAX_CHARS): {clauses: string[]; rest: string} {
    const clauses: string[] = [];
    let rest = buffer;
    while (rest.length > 0) {
        const next = nextClause(rest, maxChars);
        if (!next || next.rest.length >= rest.length)
            break;
        if (next.clause.length > 0)
            clauses.push(next.clause);
        rest = next.rest;
    }
    return {clauses, rest};
}
