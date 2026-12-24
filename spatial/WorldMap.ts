import voxmate, {DeregisterFunction, IWorldPoint} from "@voxmate/voxmate";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {pointAhead} from "./bearings";
import {isInside, lengthOf, shiftLeft} from "./geometry";
import {IAreaSpec, IDoorSpec, IMarkSpec, IRoomSpec, IWallSpec, IWorldMapSpec, Segment} from "./types";

const SHORTEST_WALL = 0.01;

// How far the area around a door reaches on both sides of it.
const DOORSTEP = 1;

type DoorHandler = (door: string, open: boolean) => void;

interface IPlace {
    spec: IRoomSpec | IAreaSpec;
    outline: IWorldPoint[];
    size: number;
}

export class WorldMap {

    readonly walls: readonly IWallSpec[];
    readonly doors: readonly IDoorSpec[];

    // From the smallest to the largest.
    private readonly places: readonly IPlace[];
    private readonly openDoors: Set<string>;
    private readonly doorHandlers: DoorHandler[] = [];

    constructor(readonly spec: IWorldMapSpec) {
        this.walls = [...edgeWalls(spec), ...spec.walls];
        this.doors = spec.doors;

        rejectDuplicates("things", [...this.walls, ...spec.doors, ...spec.rooms, ...spec.areas, ...spec.landmarks]);
        rejectDuplicates("marks", spec.marks);
        for (const {id, line} of [...spec.walls, ...spec.doors]) {
            if (lengthOf(line) < SHORTEST_WALL)
                throw new Error(`'${id}' is shorter than 1 cm`);
            rejectOutside(spec.bounds, id, endsOf(line));
        }

        this.places = [...spec.rooms, ...spec.areas].map(placeOf).sort((a, b) => a.size - b.size);
        for (const {spec: {id}, outline} of this.places)
            rejectOutside(spec.bounds, id, outline);

        this.openDoors = new Set(spec.doors.filter(door => door.open).map(door => door.id));
    }

    install(): void {
        const {world} = voxmate;

        for (const {id, line, material, solid} of this.walls)
            world.addWall(id, ...line, material, {solid});

        for (const {id, line, material} of this.doors) {
            world.addWall(id, ...line, material);
            world.setWallEnabled(id, !this.isDoorOpen(id));
            world.setArea(`door:${id}`, [
                ...endsOf(shiftLeft(line, DOORSTEP)),
                ...endsOf(shiftLeft(line, -DOORSTEP)).reverse()
            ]);
        }

        for (const {id, rect, ceilingHeight} of this.spec.rooms)
            world.setRoomZone(id, ...rect, {ceilingHeight});

        for (const area of this.spec.areas)
            world.setArea(area.id, cornersOf(area));
    }

    mark(id: string): IMarkSpec {
        return named("mark", this.spec.marks, id);
    }

    door(id: string): IDoorSpec {
        return named("door", this.doors, id);
    }

    isDoorOpen(id: string): boolean {
        return this.openDoors.has(this.door(id).id);
    }

    setDoorOpen(id: string, open: boolean): void {
        if (this.isDoorOpen(id) === open)
            return;

        if (open)
            this.openDoors.add(id);
        else
            this.openDoors.delete(id);

        voxmate.world.setWallEnabled(id, !open);
        for (const handler of [...this.doorHandlers])
            handler(id, open);
    }

    onDoorChange(handler: DoorHandler): DeregisterFunction {
        this.doorHandlers.push(handler);
        return () => void removeArrayElement(this.doorHandlers, handler);
    }

    // The smallest room or area around it.
    placeAt(point: IWorldPoint): { id: string, name: string } | null {
        const place = this.places.find(({outline}) => isInside(point, outline));
        return place ? {id: place.spec.id, name: place.spec.name} : null;
    }

    floorAt(point: IWorldPoint): string {
        const place = this.places.find(({spec, outline}) => spec.floor !== undefined && isInside(point, outline));
        return place?.spec.floor ?? this.spec.floor;
    }

    // Under somebody who enters or leaves a place. The engine tells of it while they are on the very edge,
    // where rounding decides which side they are on. A millimeter off it does not.
    floorAcross(point: IWorldPoint, crossing: "enter" | "leave", placeId: string): string {
        const {outline} = this.places.find(({spec}) => spec.id === placeId)!;
        const across = [45, 135, 225, 315].map(heading => pointAhead(point, heading, 0.001))
            .find(each => isInside(each, outline) === (crossing === "enter"));
        return this.floorAt(across ?? point);
    }

    // For the ids in enter and leave events. Those of doors are not places.
    place(id: string): IRoomSpec | IAreaSpec | null {
        return this.places.find(({spec}) => spec.id === id)?.spec ?? null;
    }

    centreOf(placeId: string): IWorldPoint {
        const spec = named("place", this.places.map(place => place.spec), placeId);
        return "rect" in spec ? middleOf(spec.rect) : centreOfArea(cornersOf(spec));
    }
}

export function middleOf([x1, y1, x2, y2]: Segment): IWorldPoint {
    return {x: (x1 + x2) / 2, y: (y1 + y2) / 2};
}

function edgeWalls({bounds, edge = "curtain"}: IWorldMapSpec): IWallSpec[] {
    const {west, south, east, north} = sidesOf(bounds);
    return [
        {id: "edge.north", line: [west, north, east, north], material: edge},
        {id: "edge.east", line: [east, north, east, south], material: edge},
        {id: "edge.south", line: [east, south, west, south], material: edge},
        {id: "edge.west", line: [west, south, west, north], material: edge}
    ];
}

function sidesOf([x1, y1, x2, y2]: Segment) {
    return {west: Math.min(x1, x2), south: Math.min(y1, y2), east: Math.max(x1, x2), north: Math.max(y1, y2)};
}

function endsOf([x1, y1, x2, y2]: Segment): IWorldPoint[] {
    return [{x: x1, y: y1}, {x: x2, y: y2}];
}

function cornersOf(area: IAreaSpec): IWorldPoint[] {
    return area.corners.map(([x, y]) => ({x, y}));
}

function placeOf(spec: IRoomSpec | IAreaSpec): IPlace {
    const outline = "rect" in spec ? cornersOfRoom(spec) : cornersOf(spec);
    return {spec, outline, size: Math.abs(sizeOf(outline))};
}

function cornersOfRoom({rect: [x1, y1, x2, y2]}: IRoomSpec): IWorldPoint[] {
    return [{x: x1, y: y1}, {x: x2, y: y1}, {x: x2, y: y2}, {x: x1, y: y2}];
}

// Each corner with the next one.
function edgesOf(outline: IWorldPoint[]): [IWorldPoint, IWorldPoint][] {
    return outline.map((corner, i) => [corner, outline[(i + 1) % outline.length]] as [IWorldPoint, IWorldPoint]);
}

// Negative if the corners go clockwise.
function sizeOf(outline: IWorldPoint[]): number {
    return edgesOf(outline).reduce((sum, [a, b]) => sum + (a.x * b.y - b.x * a.y) / 2, 0);
}

// The centre of gravity. An area that bends can have it outside, and then it is the middle of its widest
// part at that height.
function centreOfArea(outline: IWorldPoint[]): IWorldPoint {
    const size = sizeOf(outline);
    const centre = {x: 0, y: 0};
    for (const [a, b] of edgesOf(outline)) {
        const share = (a.x * b.y - b.x * a.y) / (6 * size);
        centre.x += (a.x + b.x) * share;
        centre.y += (a.y + b.y) * share;
    }
    return isInside(centre, outline) ? centre : middleOfWidest(outline, centre.y);
}

function middleOfWidest(outline: IWorldPoint[], y: number): IWorldPoint {
    const crossings = edgesOf(outline)
        .filter(([a, b]) => (a.y > y) !== (b.y > y))
        .map(([a, b]) => a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y))
        .sort((a, b) => a - b);

    let [west, east] = crossings;
    for (let i = 2; i < crossings.length; i += 2)
        if (crossings[i + 1] - crossings[i] > east - west)
            [west, east] = [crossings[i], crossings[i + 1]];
    return {x: (west + east) / 2, y};
}

function named<T extends { id: string }>(kind: string, things: readonly T[], id: string): T {
    const thing = things.find(each => each.id === id);
    if (!thing)
        throw new Error(`the map has no ${kind} '${id}'`);
    return thing;
}

function rejectDuplicates(kind: string, things: { id: string }[]) {
    const ids = new Set<string>();
    for (const {id} of things) {
        if (ids.has(id))
            throw new Error(`the map has two ${kind} called '${id}'`);
        ids.add(id);
    }
}

function rejectOutside(bounds: Segment, id: string, points: IWorldPoint[]) {
    const {west, south, east, north} = sidesOf(bounds);
    if (points.some(({x, y}) => x < west || x > east || y < south || y > north))
        throw new Error(`'${id}' is outside the map`);
}
