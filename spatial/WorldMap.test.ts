import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldPoint} from "@voxmate/voxmate";
import {FakeWorld} from "./fakeWorld";
import {IAreaSpec, IDoorSpec, IRoomSpec, IWallSpec, IWorldMapSpec, Segment} from "./types";
import {middleOf, WorldMap} from "./WorldMap";

const VILLAGE: IWorldMapSpec = {
    name: "Village",
    bounds: [-20, -20, 20, 20],
    floor: "grass",
    walls: [
        {id: "inn.south", line: [0, 0, 8, 0], material: "wood"},
        {id: "inn.window", line: [8, 0, 8, 6], material: "glass", window: "Back window"},
        {id: "hedge", line: [-5, -5, -5, 5], material: "curtain", solid: false}
    ],
    doors: [
        {id: "front", name: "Front door", line: [2, 6, 4, 6], material: "wood", open: true},
        {id: "cellar", name: "Cellar door", line: [0, 2, 0, 3], material: "brick", open: false}
    ],
    rooms: [
        {id: "inn", name: "The Inn", rect: [8, 6, 0, 0], floor: "wood", ceilingHeight: 3.2},
        {id: "snug", name: "The Snug", rect: [0, 0, 3, 3], floor: "carpet"}
    ],
    areas: [
        {id: "square", name: "The Square", corners: [[-10, -10], [10, -10], [10, 10], [-10, 10]], floor: "cobbles"},
        {id: "bench", name: "The Bench", corners: [[4, 4], [8, 4], [8, 6]]}
    ],
    landmarks: [{id: "bell", name: "Church bell", x: 45, y: 40, sound: "core/bell.ogg"}],
    marks: [{id: "bar", x: 4, y: 3, facing: 90}]
};

function mapWith(changes: Partial<IWorldMapSpec> = {}): WorldMap {
    return new WorldMap({...VILLAGE, ...changes});
}

function installed(changes: Partial<IWorldMapSpec> = {}): WorldMap {
    const map = mapWith(changes);
    map.install();
    return map;
}

function wall(id: string, line: Segment): IWallSpec {
    return {id, line, material: "wood"};
}

function door(id: string, line: Segment): IDoorSpec {
    return {id, name: id, line, material: "wood", open: false};
}

function room(id: string, rect: Segment): IRoomSpec {
    return {id, name: id, rect, floor: "wood"};
}

function area(id: string, corners: [number, number][]): IAreaSpec {
    return {id, name: id, corners};
}

function expectAt(point: IWorldPoint, x: number, y: number) {
    expect(point.x).toBeCloseTo(x);
    expect(point.y).toBeCloseTo(y);
}

beforeEach(() => {
    engine.world = new FakeWorld();
});

describe("setting the map up in the engine", () => {

    test("walls keep their line and material, and stop people unless they say otherwise", () => {
        installed();
        expect(engine.world.walls.get("inn.window"))
            .toEqual({line: [8, 0, 8, 6], material: "glass", enabled: true, solid: true});
        expect(engine.world.walls.get("hedge"))
            .toEqual({line: [-5, -5, -5, 5], material: "curtain", enabled: true, solid: false});
    });

    test("walls run along all four edges, whichever corners the bounds name", () => {
        installed({bounds: [20, -20, -20, 20]});
        const lines = ["north", "east", "south", "west"].map(side => engine.world.walls.get(`edge.${side}`).line);
        expect(lines).toEqual([[-20, 20, 20, 20], [20, 20, 20, -20], [20, -20, -20, -20], [-20, -20, -20, 20]]);
        expect(engine.world.walls.get("edge.north")).toMatchObject({material: "curtain", solid: true});
    });

    test("the edge can be made of something else", () => {
        installed({edge: "brick"});
        expect(engine.world.walls.get("edge.west").material).toBe("brick");
    });

    test("a door is a wall that is switched off while it is open", () => {
        installed();
        expect(engine.world.walls.get("front")).toEqual({line: [2, 6, 4, 6], material: "wood", enabled: false, solid: true});
        expect(engine.world.walls.get("cellar")).toMatchObject({material: "brick", enabled: true});
    });

    test("a door has an area that reaches a meter to both sides", () => {
        installed();
        expect(engine.world.areas.get("door:front").corners)
            .toEqual([{x: 2, y: 7}, {x: 4, y: 7}, {x: 4, y: 5}, {x: 2, y: 5}]);
        expect(engine.world.areas.get("door:cellar").corners)
            .toEqual([{x: -1, y: 2}, {x: -1, y: 3}, {x: 1, y: 3}, {x: 1, y: 2}]);
    });

    test("rooms become room zones, and areas become areas", () => {
        installed();
        expect(engine.world.called("setRoomZone")[0]).toEqual(["inn", 8, 6, 0, 0, {ceilingHeight: 3.2}]);
        expect(engine.world.areas.get("bench").corners).toEqual([{x: 4, y: 4}, {x: 8, y: 4}, {x: 8, y: 6}]);
    });

    test("doors stay as they are when the map is set up again", () => {
        const map = installed();
        map.setDoorOpen("front", false);
        engine.world.clearScene();
        map.install();
        expect(engine.world.walls.get("front").enabled).toBe(true);
    });
});

describe("doors", () => {

    test("start as the map says", () => {
        const map = mapWith();
        expect(map.isDoorOpen("front")).toBe(true);
        expect(map.isDoorOpen("cellar")).toBe(false);
    });

    test("change in the engine before anybody hears about it", () => {
        const map = installed();
        const seen: any[] = [];
        map.onDoorChange((id, open) => seen.push([id, open, map.isDoorOpen(id), engine.world.walls.get(id).enabled]));

        map.setDoorOpen("cellar", true);
        map.setDoorOpen("front", false);

        expect(seen).toEqual([["cellar", true, true, false], ["front", false, false, true]]);
    });

    test("that are already open or closed change nothing", () => {
        const map = installed();
        const handler = vi.fn();
        map.onDoorChange(handler);
        engine.world.forget();

        map.setDoorOpen("front", true);
        map.setDoorOpen("cellar", false);

        expect(handler).not.toHaveBeenCalled();
        expect(engine.world.calls).toEqual([]);
    });

    test("are no longer reported to a handler that was removed", () => {
        const map = installed();
        const [first, second] = [vi.fn(), vi.fn()];
        const remove = map.onDoorChange(first);
        map.onDoorChange(second);

        remove();
        map.setDoorOpen("cellar", true);

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith("cellar", true);
    });
});

describe("where somebody is", () => {

    test("is the smallest room or area around them", () => {
        const map = mapWith();
        expect(map.placeAt({x: 1, y: 1})).toEqual({id: "snug", name: "The Snug"});
        expect(map.placeAt({x: 6, y: 1})).toEqual({id: "inn", name: "The Inn"});
        expect(map.placeAt({x: 7, y: 4.5})).toEqual({id: "bench", name: "The Bench"});
        expect(map.placeAt({x: -9, y: 0})).toEqual({id: "square", name: "The Square"});
        expect(map.placeAt({x: 15, y: 15})).toBeNull();
    });

    test("has the floor of the smallest place that names one, or else the map's", () => {
        const map = mapWith();
        expect(map.floorAt({x: 1, y: 1})).toBe("carpet");
        expect(map.floorAt({x: 7, y: 4.5})).toBe("wood");
        expect(map.floorAt({x: -9, y: 0})).toBe("cobbles");
        expect(map.floorAt({x: 15, y: 15})).toBe("grass");
    });

    test("has the floor they walk onto when they cross an edge, whichever way they face", () => {
        const map = mapWith({
            rooms: [{...room("west", [0, 0, 5, 5]), floor: "carpet"}, {...room("east", [5, 0, 10, 5]), floor: "wood"}],
            areas: [{id: "yard", name: "Yard", corners: [[5, 5], [10, 5], [5, 10]], floor: "gravel"}]
        });
        const between = {x: 5, y: 2};
        expect(map.floorAcross(between, "enter", "east")).toBe("wood");
        expect(map.floorAcross(between, "leave", "east")).toBe("carpet");
        expect(map.floorAcross(between, "enter", "west")).toBe("carpet");
        expect(map.floorAcross(between, "leave", "west")).toBe("wood");

        const slanted = {x: 7.3, y: 7.7};
        expect(map.floorAcross(slanted, "enter", "yard")).toBe("gravel");
        expect(map.floorAcross(slanted, "leave", "yard")).toBe("grass");
    });

    test("has the floor under them when they are past the edge already", () => {
        const map = mapWith();
        expect(map.floorAcross({x: 7, y: 5}, "enter", "inn")).toBe("wood");
        expect(map.floorAcross({x: 7, y: 5}, "leave", "inn")).toBe("wood");
    });

    test("is the same room as in the engine on the line between two rooms", () => {
        const map = mapWith({rooms: [room("west", [0, 0, 5, 5]), room("east", [5, 0, 10, 5])], areas: []});
        expect(map.placeAt({x: 5, y: 2})).toMatchObject({id: "east"});
    });
});

describe("looking things up", () => {

    test("a place is found by the id in an event, and a doorstep is not a place", () => {
        const map = mapWith();
        expect(map.place("snug")).toBe(VILLAGE.rooms[1]);
        expect(map.place("square")).toBe(VILLAGE.areas[0]);
        expect(map.place("door:front")).toBeNull();
    });

    test("marks and doors are found by id", () => {
        const map = mapWith();
        expect(map.mark("bar")).toEqual({id: "bar", x: 4, y: 3, facing: 90});
        expect(map.door("cellar").name).toBe("Cellar door");
    });

    test("an unknown mark, door or place is named in the error", () => {
        const map = mapWith();
        expect(() => map.mark("moon")).toThrow("no mark 'moon'");
        expect(() => map.door("moon")).toThrow("no door 'moon'");
        expect(() => map.isDoorOpen("moon")).toThrow("no door 'moon'");
        expect(() => map.setDoorOpen("moon", true)).toThrow("no door 'moon'");
        expect(() => map.centreOf("moon")).toThrow("no place 'moon'");
    });

    test("the middle of a line is halfway between its ends", () => {
        expect(middleOf([2, 6, 4, 10])).toEqual({x: 3, y: 8});
    });
});

describe("the centre of a place", () => {

    test("is the middle of a room", () => {
        expect(mapWith().centreOf("inn")).toEqual({x: 4, y: 3});
    });

    test("is the centre of gravity of an area, whichever way round its corners go", () => {
        const map = mapWith({areas: [
            area("bench", [[4, 4], [8, 4], [8, 6]]),
            area("bank", [[8, 6], [8, 4], [4, 4]])
        ]});
        expectAt(map.centreOf("bench"), 20 / 3, 14 / 3);
        expectAt(map.centreOf("bank"), 20 / 3, 14 / 3);
    });

    test("lies inside an area that bends around it", () => {
        const map = mapWith({areas: [
            area("moat", [[0, 0], [10, 0], [10, 8], [7, 8], [7, 2], [2, 2], [2, 8], [0, 8]])
        ]});
        expectAt(map.centreOf("moat"), 8.5, 3.4);
    });
});

describe("a map with a mistake in it", () => {

    const outside: [number, number][] = [[0, 0], [21, 0], [0, 5]];

    test.each<[string, Partial<IWorldMapSpec>, string]>([
        ["two walls with one id", {walls: [wall("a", [0, 0, 1, 0]), wall("a", [0, 1, 1, 1])]}, "a"],
        ["a wall and a door with one id", {walls: [wall("front", [0, 0, 1, 0])]}, "front"],
        ["a wall with the id of an edge", {walls: [wall("edge.north", [0, 0, 1, 0])]}, "edge.north"],
        ["a room and an area with one id", {rooms: [room("square", [0, 0, 1, 1])]}, "square"],
        ["a room and a landmark with one id", {rooms: [room("bell", [0, 0, 1, 1])]}, "bell"],
        ["two marks with one id", {marks: [{id: "bar", x: 0, y: 0}, {id: "bar", x: 1, y: 1}]}, "bar"],
        ["a wall without a length", {walls: [wall("dot", [1, 1, 1.005, 1])]}, "dot"],
        ["a door without a length", {doors: [door("dot", [1, 1, 1, 1.005])]}, "dot"],
        ["a wall that ends outside", {walls: [wall("pier", [0, 0, 20.5, 0])]}, "pier"],
        ["a door that starts outside", {doors: [door("gate", [0, -21, 0, 0])]}, "gate"],
        ["a room that reaches outside", {rooms: [room("barn", [15, 15, 25, 18])]}, "barn"],
        ["an area that reaches outside", {areas: [area("field", outside)]}, "field"]
    ])("is refused for %s", (_mistake, changes, culprit) => {
        expect(() => mapWith(changes)).toThrow(`'${culprit}'`);
    });

    test("may have marks outside, marks that share an id with a wall, and walls that end on the edge", () => {
        expect(() => mapWith({
            walls: [wall("fence", [0, 0, 0, 20])],
            marks: [{id: "fence", x: 0, y: 0}, {id: "far", x: 90, y: 0}]
        })).not.toThrow();
    });
});
