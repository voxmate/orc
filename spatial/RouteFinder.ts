import {IWorldPoint} from "@voxmate/voxmate";
import {crossingOf, distanceBetween, distanceTo, lengthOf, lineBetween, shiftLeft, sideOf} from "./geometry";
import {Segment} from "./types";
import {middleOf, WorldMap} from "./WorldMap";

export interface IRoute {
    points: IWorldPoint[];                // without the start
    lengthM: number;
    doors: { id: string, atM: number }[]; // in the order they are passed, with the distance along the route
}

export type RouteResult =
    | { found: true, route: IRoute }
    // The closed door in the way and the way up to it, or nothing if no open door would help.
    | { found: false, door: string | null, route: IRoute | null };

// The engine stops an object 0.1 mm before it touches a wall, so a route needs a little more than the radius.
const SPARE = 0.001;

// How much further out than the radius a route turns round the end of a wall.
const CORNER_MARGIN = 0.1;

// How much further away than the radius somebody stands in front of a closed door.
const DOOR_MARGIN = 0.2;

// Corners and ends of walls this close together are one.
const SAME_SPOT = 0.001;

// How finely the surroundings of a spot are searched for a place to stand.
const RING_STEP = 0.01;
const RING_SPOTS = 32;

// How finely a way is followed to find where it comes up to a closed door.
const STRIDE = 0.05;

interface IBarrier {
    id: string;
    line: Segment;
    // The box around everything that is too close to it.
    west: number;
    south: number;
    east: number;
    north: number;
}

interface ILink {
    to: number;
    lengthM: number;
    doors: IBarrier[]; // that have to be open
}

export class RouteFinder {

    private readonly clearance: number;
    private readonly walls: IBarrier[];
    private readonly doors: IBarrier[];
    private readonly corners: IWorldPoint[];
    private readonly links: ILink[][];

    constructor(map: WorldMap, private readonly radius: number = 0.3) {
        this.clearance = radius + SPARE;
        this.walls = map.walls.filter(wall => wall.solid !== false).map(wall => barrierOf(wall, this.clearance));
        this.doors = map.doors.map(door => barrierOf(door, this.clearance));
        this.corners = this.findCorners();
        this.links = this.linkCorners();
    }

    find(from: IWorldPoint, to: IWorldPoint, isOpen: (door: string) => boolean): RouteResult {

        const shortest = this.search(from, to, []);
        if (!shortest)
            return {found: false, door: null, route: null};

        const shut = this.doors.filter(door => !isOpen(door.id));
        const stop = this.upToClosedDoor(shortest, shut);
        if (!stop)
            return {found: true, route: this.routeAlong(shortest)};

        const detour = this.search(from, to, shut);
        if (detour)
            return {found: true, route: this.routeAlong(detour)};

        return {found: false, door: stop.door, route: this.routeAlong(stop.spots)};
    }

    // region Linking the corners, once

    private findCorners(): IWorldPoint[] {
        const corners: IWorldPoint[] = [];
        for (const {line} of [...this.walls, ...this.doors])
            for (const end of [{x: line[0], y: line[1]}, {x: line[2], y: line[3]}])
                for (const corner of this.cornersAround(end))
                    if (this.canStand(corner, this.walls) && !corners.some(other => isSameSpot(corner, other)))
                        corners.push(corner);
        return corners;
    }

    // The doors that end here may be open or closed, and each combination has corners of its own.
    private cornersAround(end: IWorldPoint): IWorldPoint[] {
        let combinations = [concat(this.walls.map(wall => directionsFrom(end, wall.line)))];
        for (const door of this.doors) {
            const directions = directionsFrom(end, door.line);
            if (directions.length > 0)
                combinations = [...combinations, ...combinations.map(others => [...others, ...directions])];
        }
        return concat(combinations.map(directions => turnsAround(end, directions, this.radius + CORNER_MARGIN)));
    }

    private linkCorners(): ILink[][] {
        const links: ILink[][] = this.corners.map(() => []);
        for (let a = 0; a < this.corners.length; ++a)
            for (let b = a + 1; b < this.corners.length; ++b) {
                const way = lineBetween(this.corners[a], this.corners[b]);
                if (!this.isClear(way, this.walls))
                    continue;
                const back = lineBetween(this.corners[b], this.corners[a]);
                const lengthM = lengthOf(way);
                links[a].push({to: b, lengthM, doors: this.doors.filter(door => this.stops(door, way))});
                links[b].push({to: a, lengthM, doors: this.doors.filter(door => this.stops(door, back))});
            }
        return links;
    }

    // endregion

    // region What is in the way

    private isClear(way: Segment, barriers: IBarrier[]): boolean {
        for (let i = 0; i < barriers.length; ++i)
            if (this.stops(barriers[i], way))
                return false;
        return true;
    }

    private stops(barrier: IBarrier, way: Segment): boolean {
        if ((way[0] < barrier.west && way[2] < barrier.west) || (way[0] > barrier.east && way[2] > barrier.east)
            || (way[1] < barrier.south && way[3] < barrier.south) || (way[1] > barrier.north && way[3] > barrier.north))
            return false;

        // Somebody who already stands closer may still walk away from it, as in the engine.
        const least = Math.min(this.clearance, distanceTo(barrier.line, way[0], way[1]));
        return distanceBetween(way, barrier.line) < least;
    }

    private canStand({x, y}: IWorldPoint, barriers: IBarrier[]): boolean {
        for (let i = 0; i < barriers.length; ++i) {
            const {line, west, south, east, north} = barriers[i];
            if (x > west && x < east && y > south && y < north && distanceTo(line, x, y) < this.clearance)
                return false;
        }
        return true;
    }

    // Where somebody ends up who wants to go there: the spot itself, or else all those nearest to it. On a
    // wall these are on both sides, and the shortest way decides between them.
    private placesToStand(spot: IWorldPoint, barriers: IBarrier[]): IWorldPoint[] {
        if (this.canStand(spot, barriers))
            return [{x: spot.x, y: spot.y}];

        for (let away = RING_STEP; ; away += RING_STEP) {
            const places: IWorldPoint[] = [];
            for (let i = 0; i < RING_SPOTS; ++i) {
                const place = spotAt(spot, 2 * Math.PI * i / RING_SPOTS, away);
                if (this.canStand(place, barriers))
                    places.push(place);
            }
            if (places.length > 0)
                return places;
        }
    }

    // endregion

    // region Finding the way

    // The spots on the shortest way, with both ends, or null if there is none.
    private search(from: IWorldPoint, to: IWorldPoint, shut: IBarrier[]): IWorldPoint[] | null {

        const barriers = [...this.walls, ...shut];
        const firstGoal = this.corners.length;
        const spots = [...this.corners, ...this.placesToStand(to, barriers), from];
        const start = spots.length - 1;

        const lengths = spots.map(() => Infinity);
        const previous = spots.map(() => start);
        const frontier = new Set([start]);
        lengths[start] = 0;

        const reach = (next: number, at: number, lengthM: number) => {
            if (lengths[at] + lengthM >= lengths[next])
                return;
            lengths[next] = lengths[at] + lengthM;
            previous[next] = at;
            frontier.add(next);
        };

        while (frontier.size > 0) {
            const at = nearestOf(frontier, lengths);
            frontier.delete(at);

            if (at >= firstGoal && at !== start) {
                const way = [spots[at]];
                for (let i = at; i !== start; i = previous[i])
                    way.unshift(spots[previous[i]]);
                return way;
            }

            if (at !== start)
                for (const {to: next, lengthM, doors} of this.links[at])
                    if (!doors.some(door => shut.includes(door)))
                        reach(next, at, lengthM);

            for (let next = at === start ? 0 : firstGoal; next < start; ++next) {
                const way = lineBetween(spots[at], spots[next]);
                if (this.isClear(way, barriers))
                    reach(next, at, lengthOf(way));
            }
        }
        return null;
    }

    // As far along these spots as the first closed door lets somebody, or null if there is none on the way.
    private upToClosedDoor(spots: IWorldPoint[], shut: IBarrier[]): { door: string, spots: IWorldPoint[] } | null {
        for (let i = 1; i < spots.length; ++i) {
            const leg = lineBetween(spots[i - 1], spots[i]);
            const inTheWay = shut.filter(door => this.stops(door, leg));
            if (inTheWay.length === 0)
                continue;

            const {door, at} = this.comeUpTo(inTheWay, leg);
            const inFront = this.inFrontOf(door, spots[i - 1]);
            const canGetThere = this.isClear(lineBetween(spots[i - 1], inFront), [...this.walls, ...shut]);
            return {door: door.id, spots: [...spots.slice(0, i), canGetThere ? inFront : at]};
        }
        return null;
    }

    // The first of these doors on a leg that they all stand in the way of, and where one gets close to it.
    private comeUpTo(doors: IBarrier[], leg: Segment): { door: IBarrier, at: IWorldPoint } {
        const share = STRIDE / lengthOf(leg);
        for (let along = 0; ; along += share) {
            const at = {x: leg[0] + (leg[2] - leg[0]) * along, y: leg[1] + (leg[3] - leg[1]) * along};
            const door = doors.find(({line}) => distanceTo(line, at.x, at.y) <= this.radius + DOOR_MARGIN);
            if (door)
                return {door, at};
        }
    }

    private inFrontOf({line}: IBarrier, seenFrom: IWorldPoint): IWorldPoint {
        const away = this.radius + DOOR_MARGIN;
        return middleOf(shiftLeft(line, sideOf(line, seenFrom.x, seenFrom.y) >= 0 ? away : -away));
    }

    private routeAlong(spots: IWorldPoint[]): IRoute {
        const doors: { id: string, atM: number }[] = [];
        let lengthM = 0;
        for (let i = 1; i < spots.length; ++i) {
            const leg = lineBetween(spots[i - 1], spots[i]);
            for (const {id, line} of this.doors) {
                const share = crossingOf(leg, line);
                if (share !== null)
                    doors.push({id, atM: lengthM + share * lengthOf(leg)});
            }
            lengthM += lengthOf(leg);
        }
        doors.sort((a, b) => a.atM - b.atM);
        return {points: spots.slice(1), lengthM, doors};
    }

    // endregion
}

function barrierOf({id, line}: { id: string, line: Segment }, clearance: number): IBarrier {
    const [x1, y1, x2, y2] = line;
    return {
        id, line,
        west: Math.min(x1, x2) - clearance,
        south: Math.min(y1, y2) - clearance,
        east: Math.max(x1, x2) + clearance,
        north: Math.max(y1, y2) + clearance
    };
}

// The directions in which a wall leads away from a point, as angles: one from its end, two from its middle,
// and none if it does not touch the point.
function directionsFrom(point: IWorldPoint, line: Segment): number[] {
    if (distanceTo(line, point.x, point.y) > SAME_SPOT)
        return [];
    return [{x: line[0], y: line[1]}, {x: line[2], y: line[3]}]
        .filter(end => !isSameSpot(end, point))
        .map(end => Math.atan2(end.y - point.y, end.x - point.x));
}

// Where a route may turn around a point from which walls lead away in these directions. Only between two
// walls that leave more than half a circle free can turning there make a way shorter.
function turnsAround(point: IWorldPoint, directions: number[], margin: number): IWorldPoint[] {
    const sorted = [...directions].sort((a, b) => a - b);
    const corners: IWorldPoint[] = [];
    sorted.forEach((direction, i) => {
        const next = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + 2 * Math.PI;
        const turn = next - direction - Math.PI;
        if (turn < 1e-6)
            return;

        // Sharp turns take two corners, because a single one would lie far out.
        const count = turn > Math.PI / 2 + 1e-6 ? 2 : 1;
        const half = turn / count / 2;
        for (let k = 0; k < count; ++k)
            corners.push(spotAt(point, direction + Math.PI / 2 + half * (2 * k + 1), margin / Math.cos(half)));
    });
    return corners;
}

function nearestOf(frontier: Set<number>, lengths: number[]): number {
    let nearest = -1;
    for (const spot of frontier)
        if (nearest === -1 || lengths[spot] < lengths[nearest])
            nearest = spot;
    return nearest;
}

function spotAt(from: IWorldPoint, angle: number, away: number): IWorldPoint {
    return {x: from.x + Math.cos(angle) * away, y: from.y + Math.sin(angle) * away};
}

function isSameSpot(a: IWorldPoint, b: IWorldPoint): boolean {
    return Math.hypot(a.x - b.x, a.y - b.y) <= SAME_SPOT;
}

function concat<T>(lists: T[][]): T[] {
    return ([] as T[]).concat(...lists);
}
