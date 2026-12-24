import {IWorldPoint} from "@voxmate/voxmate";
import {Segment} from "./types";

const DIRECTIONS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

// To 0 up to 360 degrees.
export function wrapHeading(degrees: number): number {
    return (degrees % 360 + 360) % 360;
}

export function directionOf(heading: number): string {
    return DIRECTIONS[Math.round(wrapHeading(heading) / 45) % DIRECTIONS.length];
}

export function bearingOf(from: IWorldPoint, to: IWorldPoint): number {
    return wrapHeading(Math.atan2(to.x - from.x, to.y - from.y) * 180 / Math.PI);
}

// A negative distance is behind.
export function pointAhead({x, y}: IWorldPoint, heading: number, meters: number): IWorldPoint {
    const angle = heading * Math.PI / 180;
    return {x: x + Math.sin(angle) * meters, y: y + Math.cos(angle) * meters};
}

export function nearestOn([x1, y1, x2, y2]: Segment, {x, y}: IWorldPoint): IWorldPoint {
    const [dx, dy] = [x2 - x1, y2 - y1];
    const along = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy);
    const share = Math.min(Math.max(along, 0), 1);
    return {x: x1 + dx * share, y: y1 + dy * share};
}

export function distanceFrom(a: IWorldPoint, b: IWorldPoint): number {
    return Math.hypot(b.x - a.x, b.y - a.y);
}
