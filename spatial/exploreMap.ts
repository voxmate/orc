import {IWorldPoint, WorldMaterial} from "@voxmate/voxmate";
import {directionOf, nearestOn} from "./bearings";
import {PLAYER} from "./player";
import {IAreaSpec, IExploreRegion, IInteractable, IRoomSpec, IViewport, IWallSpec, Segment} from "./types";
import {middleOf, WorldMap} from "./WorldMap";

// The smallest region a fingertip still finds, as a share of the viewport's width.
const FINGERTIP = 0.06;

// How much the local view shows. On a screen of the usual shape that is 12 by 20 meters.
const LOCAL_SQUARE_METERS = 240;

const WALLS: { [material in WorldMaterial]: string } = {
    curtain: "Curtain", glass: "Glass wall", wood: "Wooden wall", brick: "Brick wall", concrete: "Concrete wall"
};

type Player = IWorldPoint & { facing: number };
type Box = Pick<IExploreRegion, "x" | "y" | "width" | "height">;

// Every place, and the player on top.
export function drawOverview(viewport: IViewport, map: WorldMap, player: Player): IExploreRegion[] {
    const {bounds, rooms, areas, landmarks} = map.spec;
    const [x1, y1, x2, y2] = bounds;
    const scale = Math.min(viewport.width / Math.abs(x2 - x1), viewport.height / Math.abs(y2 - y1));
    const sheet = new Sheet(viewport, middleOf(bounds), scale);

    const places = present([...rooms, ...areas].map(place =>
        sheet.region(place.id, "place", place.name, boundsOf(outlineOf(place)), map.centreOf(place.id))));
    places.sort((a, b) => b.width * b.height - a.width * a.height); // so that a small one lies on a large one

    return [...places, ...present([
        ...landmarks.map(({id, name, x, y}) =>
            sheet.region(id, "landmark", name, spotAt(pullInside({x, y}, bounds)), {x, y})),
        you(sheet, player)
    ])];
}

// What is around the player, with north up like the overview.
export function drawSurroundings(viewport: IViewport, map: WorldMap, player: Player,
                                 interactables: IInteractable[]): IExploreRegion[] {
    const scale = Math.sqrt(viewport.width * viewport.height / LOCAL_SQUARE_METERS);
    const sheet = new Sheet(viewport, player, scale);

    const windows = map.walls.filter(wall => wall.window !== undefined);
    const walls = map.walls.filter(wall => wall.window === undefined);
    const ofKind = (kind: IInteractable["kind"]) => interactables.filter(each => each.kind === kind);

    return present([
        ...concat(walls.map(wall => piecesOf(wall, sheet.fingertip).map(({id, line}) =>
            sheet.region(id, "wall", labelOf(wall), line, nearestOn(wall.line, player))))),
        ...concat(windows.map(wall => piecesOf(wall, sheet.fingertip).map(({id, line}) =>
            sheet.region(id, "window", wall.window!, line, middleOf(wall.line))))),
        ...map.doors.map(({id, name, line}) =>
            sheet.region(id, "door", `${name}, ${map.isDoorOpen(id) ? "open" : "closed"}`, line, middleOf(line))),
        ...map.spec.landmarks.map(({id, name, x, y}) => sheet.region(id, "landmark", name, spotAt({x, y}), {x, y})),
        ...[...ofKind("thing"), ...ofKind("villager")].map(({id, kind, name, x, y}) =>
            sheet.region(id, kind, name, spotAt({x, y}), {x, y})),
        you(sheet, player)
    ]);
}

// A viewport laid over part of the world.
class Sheet {

    readonly fingertip: number; // in meters

    constructor(private readonly viewport: IViewport, private readonly centre: IWorldPoint, private readonly scale: number) {
        this.fingertip = viewport.width * FINGERTIP / scale;
    }

    // Null if none of it is on the sheet.
    region(id: string, kind: IExploreRegion["kind"], label: string, extent: Segment, target: IWorldPoint): IExploreRegion | null {
        const box = this.boxAround(extent);
        return box && {id, kind, label, ...box, target};
    }

    private boxAround([x1, y1, x2, y2]: Segment): Box | null {
        const {viewport: {width, height}, centre, scale} = this;
        const across = this.fit((Math.min(x1, x2) - centre.x) * scale, (Math.max(x1, x2) - centre.x) * scale, width);
        const down = this.fit((centre.y - Math.max(y1, y2)) * scale, (centre.y - Math.min(y1, y2)) * scale, height);
        return across && down && {x: across.start, y: down.start, width: across.length, height: down.length};
    }

    // Cuts off what sticks out, and widens what is left to a fingertip. `from` and `to` count from the middle.
    private fit(from: number, to: number, size: number): { start: number, length: number } | null {
        const start = Math.max(from + size / 2, 0);
        const end = Math.min(to + size / 2, size);
        if (start - end > 1e-6) // rounding must not lose what lies exactly on the edge
            return null;
        const length = Math.max(end - start, this.fingertip * this.scale);
        return {start: Math.min(Math.max((start + end - length) / 2, 0), size - length), length};
    }
}

function you(sheet: Sheet, {x, y, facing}: Player): IExploreRegion | null {
    return sheet.region(PLAYER, "you", `You, facing ${directionOf(facing)}`, spotAt({x, y}), {x, y});
}

function labelOf({id, material}: IWallSpec): string {
    return id.startsWith("edge.") ? "Edge of the map" : WALLS[material];
}

// Regions are upright boxes, so a slanting wall becomes a row of small ones.
function piecesOf({id, line}: IWallSpec, size: number): { id: string, line: Segment }[] {
    const [x1, y1, x2, y2] = line;
    const [dx, dy] = [x2 - x1, y2 - y1];
    if (Math.min(Math.abs(dx), Math.abs(dy)) <= size)
        return [{id, line}];

    const count = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / size);
    return Array.from({length: count}, (_, i) => {
        const [from, to] = [i / count, (i + 1) / count];
        return {id: `${id}#${i + 1}`, line: [x1 + dx * from, y1 + dy * from, x1 + dx * to, y1 + dy * to] as Segment};
    });
}

export function outlineOf(place: IRoomSpec | IAreaSpec): IWorldPoint[] {
    if ("corners" in place)
        return place.corners.map(([x, y]) => ({x, y}));
    const [x1, y1, x2, y2] = place.rect;
    return [{x: x1, y: y1}, {x: x2, y: y1}, {x: x2, y: y2}, {x: x1, y: y2}];
}

function boundsOf(outline: IWorldPoint[]): Segment {
    const xs = outline.map(({x}) => x);
    const ys = outline.map(({y}) => y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function spotAt({x, y}: IWorldPoint): Segment {
    return [x, y, x, y];
}

// A landmark may stand outside the map, and is then drawn at its edge.
function pullInside({x, y}: IWorldPoint, [x1, y1, x2, y2]: Segment): IWorldPoint {
    return {
        x: Math.min(Math.max(x, Math.min(x1, x2)), Math.max(x1, x2)),
        y: Math.min(Math.max(y, Math.min(y1, y2)), Math.max(y1, y2))
    };
}

function present<T>(items: (T | null)[]): T[] {
    return items.filter((item): item is T => item !== null);
}

function concat<T>(lists: T[][]): T[] {
    return ([] as T[]).concat(...lists);
}
