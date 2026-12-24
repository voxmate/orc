import {beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldPoint} from "@voxmate/voxmate";
import {FakeWorld} from "./fakeWorld";
import {IRoute, RouteFinder, RouteResult} from "./RouteFinder";
import {IDoorSpec, IWallSpec, Segment} from "./types";
import {WorldMap} from "./WorldMap";

interface ILayout {
    walls?: Segment[];
    fences?: Segment[]; // which stop nobody
    doors?: { [id: string]: Segment };
    bounds?: Segment;
}

function mapOf({walls = [], fences = [], doors = {}, bounds = [-30, -30, 30, 30]}: ILayout): WorldMap {
    return new WorldMap({
        name: "Test",
        bounds,
        floor: "grass",
        walls: [
            ...walls.map((line, i): IWallSpec => ({id: `wall.${i}`, line, material: "brick"})),
            ...fences.map((line, i): IWallSpec => ({id: `fence.${i}`, line, material: "curtain", solid: false}))
        ],
        doors: Object.keys(doors).map((id): IDoorSpec => ({id, name: id, line: doors[id], material: "wood", open: true})),
        rooms: [],
        areas: [],
        landmarks: [],
        marks: []
    });
}

const allOpen = () => true;
const allShut = () => false;

function at(x: number, y: number): IWorldPoint {
    return {x, y};
}

function routeOf(result: RouteResult): IRoute {
    expect(result.found).toBe(true);
    return result.route!;
}

function last(route: IRoute): IWorldPoint {
    return route.points[route.points.length - 1];
}

function expectPoints(points: IWorldPoint[], expected: [number, number][]) {
    expect(points.length).toBe(expected.length);
    expected.forEach(([x, y], i) => {
        expect(points[i].x).toBeCloseTo(x);
        expect(points[i].y).toBeCloseTo(y);
    });
}

// region Distances, worked out apart from the code under test

type Measure = (past: number, beside: number) => number;

const straight: Measure = (past, beside) => Math.sqrt(past * past + beside * beside);

// As if the line were a box that grows evenly on all sides.
const square: Measure = (past, beside) => Math.max(past, beside);

// Tells how far a spot is from the line, going by how far it lies past the nearer end and beside the line.
function apartFrom([x1, y1, x2, y2]: Segment, measure: Measure = straight): (x: number, y: number) => number {
    const length = Math.hypot(x2 - x1, y2 - y1);
    const [east, north] = [(x2 - x1) / length, (y2 - y1) / length];
    return (x, y) => {
        const along = (x - x1) * east + (y - y1) * north;
        const beside = Math.abs((x - x1) * north - (y - y1) * east);
        return measure(Math.max(0, -along, along - length), beside);
    };
}

function solidLines(map: WorldMap, isOpen: (door: string) => boolean): Segment[] {
    return [
        ...map.walls.filter(wall => wall.solid !== false).map(wall => wall.line),
        ...map.doors.filter(door => !isOpen(door.id)).map(door => door.line)
    ];
}

// How close somebody comes to any of the lines on the way.
function closest(from: IWorldPoint, points: IWorldPoint[], lines: Segment[]): number {
    const distances = lines.map(line => apartFrom(line));
    let least = Infinity;
    let here = from;
    for (const next of points) {
        const steps = Math.ceil(Math.hypot(next.x - here.x, next.y - here.y) / 0.05) || 1;
        for (let i = 0; i <= steps; ++i) {
            const x = here.x + (next.x - here.x) * i / steps;
            const y = here.y + (next.y - here.y) * i / steps;
            for (const distance of distances)
                least = Math.min(least, distance(x, y));
        }
        here = next;
    }
    return least;
}

// endregion

// A room with its only door on the north side.
const ROOM: Segment[] = [[0, 0, 10, 0], [10, 0, 10, 8], [0, 0, 0, 8], [0, 8, 4, 8], [5.5, 8, 10, 8]];
const FRONT: Segment = [4, 8, 5.5, 8];

beforeEach(() => {
    engine.world = new FakeWorld();
});

describe("the shortest way", () => {

    test("is a straight line where nothing is in between", () => {
        const route = routeOf(new RouteFinder(mapOf({walls: ROOM})).find(at(-5, -5), at(-5, 3), allOpen));
        expect(route).toEqual({points: [{x: -5, y: 3}], lengthM: 8, doors: []});
    });

    test("leads round a room and in through the open door on its far side", () => {
        const map = mapOf({walls: ROOM, doors: {front: FRONT}});
        const route = routeOf(new RouteFinder(map).find(at(5, -5), at(5, 4), allOpen));

        expectPoints(route.points, [[-0.4, -0.4], [-0.4, 8.4], [4.4, 8.4], [5, 4]]);
        expect(closest(at(5, -5), route.points, solidLines(map, allOpen))).toBeGreaterThanOrEqual(0.3);

        const toTheDoor = Math.hypot(5.4, 4.6) + 8.8 + 4.8;
        const throughIt = Math.hypot(0.6, 4.4);
        expect(route.lengthM).toBeCloseTo(toTheDoor + throughIt);
        expect(route.doors.map(door => door.id)).toEqual(["front"]);
        expect(route.doors[0].atM).toBeCloseTo(toTheDoor + throughIt / 11);
    });

    test("names the doors in the order they are passed, whatever order the map has them in", () => {
        const map = mapOf({
            walls: [[-30, 0, -0.75, 0], [0.75, 0, 30, 0], [-30, 5, -0.75, 5], [0.75, 5, 30, 5]],
            doors: {second: [-0.75, 5, 0.75, 5], first: [-0.75, 0, 0.75, 0]}
        });
        const route = routeOf(new RouteFinder(map).find(at(0, -3), at(0, 9), allOpen));

        expectPoints(route.points, [[0, 9]]);
        expect(route.doors.map(door => door.id)).toEqual(["first", "second"]);
        expect(route.doors[0].atM).toBeCloseTo(3);
        expect(route.doors[1].atM).toBeCloseTo(8);
    });

    test.each([1, 1.2, 1.5])("fits through a doorway of %d m", width => {
        const map = mapOf({walls: [[-30, 0, 0, 0], [width, 0, 30, 0]]});
        const route = routeOf(new RouteFinder(map).find(at(-5, -5), at(-5, 5), allOpen));
        expectPoints(route.points, [[0.4, -0.4], [0.4, 0.4], [-5, 5]]);
        expect(closest(at(-5, -5), route.points, solidLines(map, allOpen))).toBeGreaterThanOrEqual(0.3);
    });

    test("does not squeeze through a gap that is narrower than somebody", () => {
        const map = mapOf({walls: [[-30, 0, 0, 0], [0.5, 0, 30, 0]]});
        expect(new RouteFinder(map).find(at(-5, -5), at(-5, 5), allOpen)).toEqual({found: false, door: null, route: null});
    });

    test("turns twice around walls that meet at a sharp angle", () => {
        const map = mapOf({walls: [[0, 0, -12, 2], [0, 0, -12, -2]]});
        const route = routeOf(new RouteFinder(map).find(at(-3, 3), at(-3, -3), allOpen));
        expectPoints(route.points, [[0.4, 0.339], [0.4, -0.339], [-3, -3]]);
        expect(closest(at(-3, 3), route.points, solidLines(map, allOpen))).toBeGreaterThanOrEqual(0.3);
    });

    test("leads round the free end of a wall that meets another in a T", () => {
        const map = mapOf({walls: [[-5, 0, 5, 0], [0, 0, 0, -6]]});
        const route = routeOf(new RouteFinder(map).find(at(-2, -2), at(2, -2), allOpen));
        expectPoints(route.points, [[-0.4, -6.4], [0.4, -6.4], [2, -2]]);
    });

    test("goes straight through walls that are not solid", () => {
        const map = mapOf({fences: [[-5, 0, 5, 0]]});
        const route = routeOf(new RouteFinder(map).find(at(0, -3), at(0, 3), allOpen));
        expect(route).toEqual({points: [{x: 0, y: 3}], lengthM: 6, doors: []});
    });

    test("does not exist into a room without a door", () => {
        const map = mapOf({walls: [...ROOM, FRONT]});
        expect(new RouteFinder(map).find(at(5, -5), at(5, 4), allOpen)).toEqual({found: false, door: null, route: null});
    });
});

describe("a closed door", () => {

    test("ends the way in front of it, and is named", () => {
        const map = mapOf({walls: ROOM, doors: {front: FRONT}});
        const result = new RouteFinder(map).find(at(5, -5), at(5, 4), allShut);

        expect(result).toMatchObject({found: false, door: "front"});
        const route = result.route!;
        expectPoints(route.points, [[-0.4, -0.4], [-0.4, 8.4], [4.4, 8.4], [4.75, 8.5]]);
        expect(route.lengthM).toBeCloseTo(Math.hypot(5.4, 4.6) + 8.8 + 4.8 + Math.hypot(0.35, 0.1));
        expect(route.doors).toEqual([]);
        expect(closest(at(5, -5), route.points, solidLines(map, allShut))).toBeGreaterThanOrEqual(0.3);
    });

    test("ends the way on the side somebody comes from", () => {
        const map = mapOf({walls: ROOM, doors: {front: FRONT}});
        const result = new RouteFinder(map).find(at(5, 4), at(5, 12), allShut);
        expect(result).toMatchObject({found: false, door: "front"});
        expectPoints(result.route!.points, [[4.75, 7.5]]);
    });

    test("lets villagers through, and stays closed", () => {
        const map = mapOf({walls: ROOM, doors: {front: FRONT}});
        map.install();
        const finder = new RouteFinder(map);
        map.setDoorOpen("front", false);

        expect(finder.find(at(5, -5), at(5, 4), door => map.isDoorOpen(door)).found).toBe(false);
        expect(routeOf(finder.find(at(5, -5), at(5, 4), allOpen)).doors.map(door => door.id)).toEqual(["front"]);
        expect(map.isDoorOpen("front")).toBe(false);
    });

    test("lets everybody through once it is open", () => {
        const map = mapOf({walls: ROOM, doors: {front: FRONT}});
        map.install();
        const finder = new RouteFinder(map);
        const isOpen = (door: string) => map.isDoorOpen(door);

        map.setDoorOpen("front", false);
        expect(finder.find(at(5, -5), at(5, 4), isOpen).found).toBe(false);
        map.setDoorOpen("front", true);
        expect(finder.find(at(5, -5), at(5, 4), isOpen).found).toBe(true);
    });

    test("makes somebody take a longer way through one that is open", () => {
        const map = mapOf({
            walls: [[0, 0, 6, 0], [7.5, 0, 10, 0], ...ROOM.slice(1)],
            doors: {front: FRONT, back: [6, 0, 7.5, 0]}
        });
        const finder = new RouteFinder(map);
        const isOpen = (door: string) => door === "back";

        expect(routeOf(finder.find(at(4.75, 12), at(4.75, 4), allOpen)).lengthM).toBeCloseTo(8);
        const detour = routeOf(finder.find(at(4.75, 12), at(4.75, 4), isOpen));
        expect(detour.doors.map(door => door.id)).toEqual(["back"]);
        expect(closest(at(4.75, 12), detour.points, solidLines(map, isOpen))).toBeGreaterThanOrEqual(0.3);
    });

    test("is the first of several in the way", () => {
        const map = mapOf({
            walls: [[-30, 0, -0.75, 0], [0.75, 0, 30, 0], [-30, 5, -0.75, 5], [0.75, 5, 30, 5]],
            doors: {second: [-0.75, 5, 0.75, 5], first: [-0.75, 0, 0.75, 0]}
        });
        const finder = new RouteFinder(map);

        const atFirst = finder.find(at(0, -3), at(0, 9), allShut);
        expect(atFirst).toMatchObject({found: false, door: "first"});
        expectPoints(atFirst.route!.points, [[0, -0.5]]);

        const atSecond = finder.find(at(0, -3), at(0, 9), door => door === "first");
        expect(atSecond).toMatchObject({found: false, door: "second"});
        expectPoints(atSecond.route!.points, [[0, 4.5]]);
        expect(atSecond.route!.lengthM).toBeCloseTo(7.5);
        expect(atSecond.route!.doors.map(door => door.id)).toEqual(["first"]);
    });

    test("is walked up to as close as possible when something stands in front of its middle", () => {
        const map = mapOf({
            walls: [[-30, 0, 0, 0], [3, 0, 30, 0], [1.5, -0.6, 1.5, -4]],
            doors: {gate: [0, 0, 3, 0]}
        });
        const result = new RouteFinder(map).find(at(0.7, -4), at(0.7, 4), allShut);

        expect(result).toMatchObject({found: false, door: "gate"});
        expect(last(result.route!).x).toBeCloseTo(0.7);
        expect(last(result.route!).y).toBeGreaterThan(-0.51);
        expect(last(result.route!).y).toBeLessThan(-0.4);
    });

    test("that stands by itself is walked round", () => {
        const map = mapOf({doors: {gate: [-1, 0, 1, 0]}});
        const route = routeOf(new RouteFinder(map).find(at(0, -3), at(0, 3), allShut));
        expect(route.lengthM).toBeCloseTo(2 * Math.hypot(1.4, 2.6) + 0.8);
        expect(route.doors).toEqual([]);
    });

    test("at the corner of a building is walked round like a wall", () => {
        const map = mapOf({
            walls: [[0, 0, 0, 8], [1.2, 8, 10, 8]],
            doors: {side: [0, 8, 1.2, 8]}
        });
        const route = routeOf(new RouteFinder(map).find(at(5, 12), at(-5, 4), allShut));
        expectPoints(route.points, [[-0.4, 8.4], [-5, 4]]);
    });
});

describe("where a way starts and ends", () => {

    const map = mapOf({walls: ROOM, doors: {front: FRONT}});
    const finder = new RouteFinder(map);

    test("somebody whose door closed right next to them can walk away on their side of it", () => {
        const route = routeOf(finder.find(at(4.75, 8.1), at(4.75, 12), allShut));
        expectPoints(route.points, [[4.75, 12]]);
    });

    test("somebody whose door closed right next to them cannot walk through it", () => {
        const result = finder.find(at(4.75, 8.1), at(4.75, 4), allShut);
        expect(result).toMatchObject({found: false, door: "front"});
        expectPoints(result.route!.points, [[4.75, 8.5]]);
    });

    test("somebody who has walked into a wall can walk on along it", () => {
        const route = routeOf(finder.find(at(5, -0.3001), at(5, 4), allOpen));
        expectPoints(route.points, [[-0.4, -0.4], [-0.4, 8.4], [4.4, 8.4], [5, 4]]);
    });

    test("somebody who is there already has nowhere to go", () => {
        const route = routeOf(finder.find(at(5, 4), at(5, 4), allOpen));
        expect(route).toEqual({points: [{x: 5, y: 4}], lengthM: 0, doors: []});
    });

    test("the last point is only a point, even if the goal is a mark", () => {
        const mark = {id: "bar", x: 5, y: 5, facing: 90};
        expect(routeOf(finder.find(at(5, 4), mark, allOpen)).points).toEqual([{x: 5, y: 5}]);
    });

    test("a goal on a wall is reached on the side somebody comes from", () => {
        const outside = last(routeOf(finder.find(at(5, -5), at(5, 0), allOpen)));
        expect(outside.x).toBeCloseTo(5, 1);
        expect(outside.y).toBeCloseTo(-0.3, 1);

        const inside = last(routeOf(finder.find(at(5, 4), at(5, 0), allOpen)));
        expect(inside.x).toBeCloseTo(5, 1);
        expect(inside.y).toBeCloseTo(0.3, 1);
    });

    test("a goal too close to a wall moves away from it, and not to its other side", () => {
        const goal = last(routeOf(finder.find(at(5, 4), at(5, -0.1), allOpen)));
        expect(goal.x).toBeCloseTo(5, 1);
        expect(goal.y).toBeCloseTo(-0.3, 1);
    });

    test("a goal in the corner of a room moves away from both walls", () => {
        const goal = last(routeOf(finder.find(at(5, 4), at(0.05, 0.05), allOpen)));
        expect(goal.x).toBeCloseTo(0.3, 1);
        expect(goal.y).toBeCloseTo(0.3, 1);
        expect(closest(goal, [goal], solidLines(map, allOpen))).toBeGreaterThanOrEqual(0.3);
    });

    test("a closed door itself can be reached from both sides", () => {
        expect(last(routeOf(finder.find(at(4.75, 12), at(4.75, 8), allShut))).y).toBeCloseTo(8.3, 1);
        expect(last(routeOf(finder.find(at(4.75, 4), at(4.75, 8), allShut))).y).toBeCloseTo(7.7, 1);
    });
});

describe("random maps", () => {

    const WIDTH = 14;
    const HEIGHT = 12;
    const CELL = 0.125;
    const COLUMNS = WIDTH / CELL + 1;
    const ROWS = HEIGHT / CELL + 1;

    // Nothing between two neighbouring spots is further than this from the nearer one.
    const HALF_STEP = CELL * Math.SQRT1_2;

    function generator(seed: number): () => number {
        return () => {
            seed = (seed + 0x6D2B79F5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    // A side of a room, cut into the wall before the door, the door, and the wall after it.
    function cut([x1, y1, x2, y2]: Segment, width: number, where: number): Segment[] {
        const length = Math.hypot(x2 - x1, y2 - y1);
        const from = (0.5 + where * (length - width - 1)) / length;
        const to = from + width / length;
        const [fromX, fromY] = [x1 + (x2 - x1) * from, y1 + (y2 - y1) * from];
        const [toX, toY] = [x1 + (x2 - x1) * to, y1 + (y2 - y1) * to];
        return [[x1, y1, fromX, fromY], [fromX, fromY, toX, toY], [toX, toY, x2, y2]];
    }

    // Four rooms with one or two doorways each, most of them with a door, and a few loose walls.
    function randomMap(random: () => number): WorldMap {
        const between = (low: number, high: number) => low + random() * (high - low);
        const walls: Segment[] = [];
        const doors: { [id: string]: Segment } = {};

        for (const left of [0, WIDTH / 2])
            for (const bottom of [0, HEIGHT / 2]) {
                const [west, south] = [left + between(0.3, 1.5), bottom + between(0.3, 1.5)];
                const [east, north] = [left + between(5, 6.6), bottom + between(4.2, 5.6)];
                const sides: Segment[] = [
                    [west, south, east, south], [east, south, east, north],
                    [west, north, east, north], [west, south, west, north]
                ];
                const doorways = [Math.floor(between(0, 4)), Math.floor(between(0, 4))];
                sides.forEach((side, i) => {
                    if (!doorways.includes(i)) {
                        walls.push(side);
                        return;
                    }
                    const [before, doorway, after] = cut(side, between(1.1, 1.5), random());
                    walls.push(before, after);
                    if (random() < 0.75)
                        doors[`door.${left}.${bottom}.${i}`] = doorway;
                });
            }

        const loose = (): Segment => {
            const [x, y] = [between(0.5, WIDTH - 0.5), between(0.5, HEIGHT - 0.5)];
            const [angle, length] = [between(0, 2 * Math.PI), between(1, 4)];
            const within = (value: number, most: number) => Math.min(Math.max(value, 0.2), most - 0.2);
            return [x, y, within(x + Math.cos(angle) * length, WIDTH), within(y + Math.sin(angle) * length, HEIGHT)];
        };
        walls.push(loose(), loose(), loose());

        return mapOf({walls, fences: [loose()], doors, bounds: [0, 0, WIDTH, HEIGHT]});
    }

    function spotAt(spot: number): IWorldPoint {
        return at(spot % COLUMNS * CELL, Math.floor(spot / COLUMNS) * CELL);
    }

    // For each spot of the grid, 1 if it is at least that far from every line.
    function freeSpots(lines: Segment[], least: number, measure: Measure): Uint8Array {
        const free = new Uint8Array(COLUMNS * ROWS).fill(1);
        for (const line of lines) {
            const distance = apartFrom(line, measure);
            for (let row = 0; row < ROWS; ++row)
                for (let column = 0; column < COLUMNS; ++column)
                    if (distance(column * CELL, row * CELL) < least)
                        free[row * COLUMNS + column] = 0;
        }
        return free;
    }

    const STEPS = [1, -1, COLUMNS, -COLUMNS, COLUMNS + 1, COLUMNS - 1, -COLUMNS + 1, -COLUMNS - 1];

    // How far it is to every spot, breadth first over the grid. A spot is looked at again when a shorter way
    // to it turns up. The edge walls keep the search away from the border.
    function walksFrom(start: number, free: Uint8Array): Float64Array {
        const lengths = new Float64Array(free.length).fill(Infinity);
        const queue: number[] = [];
        if (free[start]) {
            lengths[start] = 0;
            queue.push(start);
        }
        for (let i = 0; i < queue.length; ++i)
            for (let k = 0; k < STEPS.length; ++k) {
                const next = queue[i] + STEPS[k];
                const length = lengths[queue[i]] + (k < 4 ? CELL : CELL * Math.SQRT2);
                if (free[next] && length < lengths[next] - 1e-9) {
                    lengths[next] = length;
                    queue.push(next);
                }
            }
        return lengths;
    }

    // The grid can only tell for sure outside a narrow range. It walks once where there is more room than a
    // route needs even at its corners, so that there must be a route and it cannot be longer. And it walks
    // once with so little room that every route can be followed along the grid.
    test("have routes wherever a search on a grid finds one, no longer than there and clear of every wall", () => {
        let trips = 0;
        let decided = 0;

        for (let seed = 1; seed <= 20; ++seed) {
            const random = generator(seed);
            const map = randomMap(random);
            const finder = new RouteFinder(map);

            const standing = freeSpots(solidLines(map, allShut), 0.31, straight);
            const somewhere = (): number => {
                const spot = Math.floor(random() * standing.length);
                return standing[spot] ? spot : somewhere();
            };

            const shut = new Set(map.doors.filter(() => random() < 0.5).map(door => door.id));
            for (const isOpen of [allOpen, (door: string) => !shut.has(door)]) {
                const lines = solidLines(map, isOpen);
                const roomy = freeSpots(lines, 0.4 + HALF_STEP, square);
                const tight = freeSpots(lines, 0.3 - HALF_STEP, straight);

                for (const start of [somewhere(), somewhere()]) {
                    const roomyWalks = walksFrom(start, roomy);
                    const tightWalks = walksFrom(start, tight);

                    for (let i = 0; i < 8; ++i) {
                        const goal = somewhere();
                        const [from, to] = [spotAt(start), spotAt(goal)];
                        const trip = `map ${seed}, from ${from.x}, ${from.y} to ${to.x}, ${to.y}, shut: ${[...shut]}`;
                        const result = finder.find(from, to, isOpen);

                        ++trips;
                        if (roomyWalks[goal] < Infinity || tightWalks[goal] === Infinity)
                            ++decided;

                        if (roomyWalks[goal] < Infinity)
                            expect(result.found, trip).toBe(true);
                        if (tightWalks[goal] === Infinity)
                            expect(result.found, trip).toBe(false);

                        if (result.found) {
                            expect(result.route.lengthM, trip).toBeLessThanOrEqual(roomyWalks[goal] + 0.02);
                            expect(last(result.route), trip).toEqual(to);
                        } else {
                            const {door} = result;
                            expect(finder.find(from, to, allOpen).found, trip).toBe(door !== null);
                            if (door !== null) {
                                expect(isOpen(door), trip).toBe(false);
                                const {x, y} = last(result.route!);
                                expect(apartFrom(map.door(door).line)(x, y), trip).toBeLessThanOrEqual(0.5 + 1e-9);
                            }
                        }

                        if (result.route) {
                            expect(result.route.points.length, trip).toBeLessThanOrEqual(64);
                            expect(closest(from, result.route.points, lines), trip).toBeGreaterThanOrEqual(0.3);
                        }
                    }
                }
            }
        }

        expect(decided).toBeGreaterThan(trips / 3);
    });
});
