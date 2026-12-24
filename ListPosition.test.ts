import {describe, expect, it} from "vitest";
import {nextPosition} from "./ListPosition";

describe("nextPosition wraps from the last item of a list back to the first", () => {
    it("moves to the next item", () => {
        expect(nextPosition(0, 3)).toBe(1);
        expect(nextPosition(1, 3)).toBe(2);
    });

    it("wraps from the last item to the first", () => {
        expect(nextPosition(2, 3)).toBe(0);
        expect(nextPosition(0, 1)).toBe(0);
    });

    it("returns 0 for an empty list", () => {
        expect(nextPosition(0, 0)).toBe(0);
    });
});
