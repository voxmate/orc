import {expect, test} from "vitest";
import {Gesture} from "@voxmate/voxmate";
import {nameOnCompass} from "./navigation/compass";
import {NavGrid} from "./navigation/NavGrid";
import {directionOf} from "./spatial/bearings";
import {button, grid, placeParts} from "./screen";

function walk(...gestures: Gesture[]): string {
    const place = new NavGrid(3, 3).stepToCenter();
    gestures.forEach(gesture => place.step(gesture));
    return nameOnCompass(place.loc);
}

test("a swipe right leads east, and a swipe up leads north", () => {
    const {Up, Down, Left, Right} = Gesture;
    expect([walk(), walk(Right), walk(Left), walk(Up), walk(Down)]).toEqual(["Central", "Eastern", "Western", "Northern", "Southern"]);
    expect([walk(Up, Left), walk(Up, Right), walk(Down, Left), walk(Down, Right)])
        .toEqual(["North Western", "North Eastern", "South Western", "South Eastern"]);
});

test("a screen shows the same square on the same side", () => {
    const squares = Array.from({length: 9}, (_, index) => nameOnCompass({i: index % 3, j: Math.floor(index / 3)}));
    const placed = placeParts({rows: [grid(3, squares.map(name => button(name, () => undefined)))]});
    const at = (name: string) => placed.find(({part}) => part.text === name)!.region;
    expect(at("Western").x).toBeLessThan(at("Eastern").x);
    expect(at("Northern").y).toBeLessThan(at("Southern").y);
});

test("the names agree with the directions in worlds of sound", () => {
    expect([0, 90, 180, 270].map(directionOf)).toEqual(["north", "east", "south", "west"]);
    expect([walk(Gesture.Up), walk(Gesture.Right), walk(Gesture.Down), walk(Gesture.Left)].map(name => name.toLowerCase()))
        .toEqual([0, 90, 180, 270].map(heading => `${directionOf(heading)}ern`));
});

test("a square outside the grid has no name", () => {
    expect(() => nameOnCompass({i: 3, j: 0})).toThrow("not in a grid");
});
