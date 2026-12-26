import {IWorldPoint} from "@voxmate/voxmate";
import {bearingOf, directionOf, distanceFrom, nearestOn, wrapHeading} from "./bearings";
import {outlineOf} from "./exploreMap";
import {isInside, lineBetween} from "./geometry";
import {IInteractable} from "./types";
import {WorldMap} from "./WorldMap";

// Of the things within reach, so that it stays short in a crowd.
const MOST_NAMED = 2;

const SIDES = [
    "ahead", "ahead, to the right", "to the right", "behind you, to the right",
    "behind you", "behind you, to the left", "to the left", "ahead, to the left"
];

export type Sight = { name: string, at: IWorldPoint };

// Where the player is, then what they can use right now, then the nearest thing they could walk to.
export function describePosition(map: WorldMap, player: IWorldPoint & { facing: number },
                                 withinReach: IInteractable[], outOfReach: IInteractable[]): string {
    const place = map.placeAt(player) ?? map.spec;
    // A landmark such as a fountain can also be a thing to use, and is named only once.
    const [next] = [...outOfReach.map(each => ({name: nameOf(each), at: each})), ...landmarksAndPlaces(map, player)]
        .filter(({name}) => !withinReach.some(each => nameOf(each) === name))
        .sort((a, b) => distanceFrom(player, a.at) - distanceFrom(player, b.at));
    return [
        `${place.name}, facing ${directionOf(player.facing)}.`,
        ...withinReach.slice(0, MOST_NAMED).map(each => describeWithinReach(map, each)),
        ...(next ? [describeSight(next, player)] : [])
    ].join(" ");
}

// At the beginning of a sentence.
export function withArticle(name: string): string {
    const hasOne = /^the |'s? /i.test(name); // "the Old Mill" or "Marta's Tavern"
    return hasOne ? name.charAt(0).toUpperCase() + name.slice(1) : `The ${name}`;
}

function nameOf({kind, name}: IInteractable): string {
    return kind === "villager" ? name : withArticle(name);
}

function describeWithinReach(map: WorldMap, each: IInteractable): string {
    return each.kind === "door"
        ? `${nameOf(each)} beside you is ${map.isDoorOpen(each.id) ? "open" : "closed"}.`
        : `${nameOf(each)} is beside you.`;
}

export function describeSight({name, at}: Sight, player: IWorldPoint & { facing: number }): string {
    const distance = distanceFrom(player, at);
    if (distance < 1)
        return `${name} is beside you.`;
    const meters = Math.round(distance);
    const side = SIDES[Math.round(wrapHeading(bearingOf(player, at) - player.facing) / 45) % SIDES.length];
    return `${name} is ${meters} ${meters === 1 ? "meter" : "meters"} ${side}.`;
}

// Without the places the player is in. The others count from their nearest side.
function landmarksAndPlaces({spec: {landmarks, rooms, areas}}: WorldMap, player: IWorldPoint): Sight[] {
    return [
        ...landmarks.map(({name, x, y}) => ({name: withArticle(name), at: {x, y}})),
        ...[...rooms, ...areas]
            .map(place => ({name: withArticle(place.name), outline: outlineOf(place)}))
            .filter(({outline}) => !isInside(player, outline))
            .map(({name, outline}) => ({name, at: nearestOnOutline(outline, player)}))
    ];
}

function nearestOnOutline(outline: IWorldPoint[], player: IWorldPoint): IWorldPoint {
    return outline
        .map((corner, i) => nearestOn(lineBetween(corner, outline[(i + 1) % outline.length]), player))
        .reduce((nearest, spot) => distanceFrom(player, spot) < distanceFrom(player, nearest) ? spot : nearest);
}
