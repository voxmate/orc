import {IWorldPoint} from "@voxmate/voxmate";
import {Segment} from "./types";

export function lineBetween(from: IWorldPoint, to: IWorldPoint): Segment {
    return [from.x, from.y, to.x, to.y];
}

export function lengthOf([x1, y1, x2, y2]: Segment): number {
    return Math.hypot(x2 - x1, y2 - y1);
}

// The same line further to its left, seen from its first end to its second. A negative distance moves it
// to the right.
export function shiftLeft(line: Segment, meters: number): Segment {
    const [x1, y1, x2, y2] = line;
    const share = meters / lengthOf(line);
    const [dx, dy] = [(y1 - y2) * share, (x2 - x1) * share];
    return [x1 + dx, y1 + dy, x2 + dx, y2 + dy];
}

// The next four run for every wall and every pair of corners when a map loads, so they do not allocate.

// Positive to the left of the line, negative to its right.
export function sideOf(line: Segment, x: number, y: number): number {
    return (line[2] - line[0]) * (y - line[1]) - (line[3] - line[1]) * (x - line[0]);
}

export function distanceTo(line: Segment, x: number, y: number): number {
    const dx = line[2] - line[0];
    const dy = line[3] - line[1];
    // A way that leads nowhere has no length to divide by.
    const along = ((x - line[0]) * dx + (y - line[1]) * dy) / (dx * dx + dy * dy || 1);
    const share = along < 0 ? 0 : along > 1 ? 1 : along;
    const offX = x - line[0] - dx * share;
    const offY = y - line[1] - dy * share;
    return Math.sqrt(offX * offX + offY * offY);
}

// Where a way crosses a line, as a share of the way, or null. The line itself belongs to its left side, so
// that two ways which meet on it cross it once together.
export function crossingOf(way: Segment, line: Segment): number | null {
    const from = sideOf(line, way[0], way[1]);
    const to = sideOf(line, way[2], way[3]);
    if ((from >= 0) === (to >= 0))
        return null;
    if (sideOf(way, line[0], line[1]) * sideOf(way, line[2], line[3]) > 0)
        return null;
    return from / (from - to);
}

export function distanceBetween(a: Segment, b: Segment): number {
    if (crossingOf(a, b) !== null)
        return 0;
    return Math.min(
        distanceTo(b, a[0], a[1]), distanceTo(b, a[2], a[3]),
        distanceTo(a, b[0], b[1]), distanceTo(a, b[2], b[3]));
}

// The engine's own rule, so that both agree on somebody who stands exactly on the edge.
export function isInside({x, y}: IWorldPoint, corners: readonly IWorldPoint[]): boolean {
    let inside = false;
    for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
        const [a, b] = [corners[i], corners[j]];
        if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x)
            inside = !inside;
    }
    return inside;
}
