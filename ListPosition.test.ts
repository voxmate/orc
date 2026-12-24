import {describe, expect, it} from "vitest";
import {nextPosition} from "./ListPosition";

describe("nextPosition wraps from the last item of a list back to the first", () => {
    it("moves to the next item", () => {
        expect(nextPosition(0, 3)).toBe(1);
        expect(nextPosition(1, 3)).toBe(2);
    });
});
