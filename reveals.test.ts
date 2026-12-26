import {expect, test} from "vitest";
import type {RolodexEntryBuilder} from "./rolodex";

test("TypeScript refuses an entry that both expands and reveals", () => {
    const refused = (entry: RolodexEntryBuilder) => {
        // @ts-expect-error
        entry.expand(async () => 1).reveals("aB3");
        // @ts-expect-error
        entry.reveals("aB3").sensitive().expand(async () => 1);
        entry.reveals(async () => "aB3", {spell: false}).showWhen(async () => true).first();
    };
    expect(refused).toBeTypeOf("function");
});
