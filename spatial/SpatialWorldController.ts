import voxmate, {IWorldPoint} from "@voxmate/voxmate";
import {bearingOf, distanceFrom, nearestOn, pointAhead, wrapHeading} from "./bearings";
import {describePosition, withArticle} from "./describing";
import {drawOverview, drawSurroundings} from "./exploreMap";
import {crossingOf, lineBetween} from "./geometry";
import {PLAYER} from "./player";
import {SpatialWorld} from "./SpatialWorld";
import {IExploreRegion, IInteractable, ISpatialWorldController, IViewport, WalkOutcome} from "./types";

// How far from somebody the player stops who walks up to them. Any closer, and their voice comes from nowhere.
const ARMS_LENGTH = 1;

// What the controller needs from the activity.
export interface IControllerHost {
    onInteract(target: IInteractable): Promise<void>;
    openMenu(): Promise<void>;
    say(text: string): void;
}

export class SpatialWorldController implements ISpatialWorldController {

    private host!: IControllerHost;
    private marching = false; // walking the way the player faces, and not along a route

    constructor(private readonly world: SpatialWorld) {
    }

    // Before the first driver is attached.
    serve(host: IControllerHost): void {
        this.host = host;
    }

    get heading(): number {
        return this.world.player().facing;
    }

    get walking(): boolean {
        return this.world.isWalking(PLAYER);
    }

    get anyoneMoving(): boolean {
        return this.world.anyoneMoving;
    }

    // region Walking

    walkForward(): void {
        this.march(this.heading).catch(this.world.fail);
    }

    async walkTo(x: number, y: number): Promise<WalkOutcome> {
        const outcome = await this.goTo({x, y});
        if (outcome.reason === "closed_door")
            this.sayClosed(outcome.door);
        return outcome;
    }

    stepBack(): void {
        if (this.walking)
            return;
        const {walkSpeed: speed, stepBack} = this.world.tuning;
        const player = this.world.player();
        const behind = pointAhead(player, player.facing, -stepBack);
        this.world.travel(PLAYER, () => voxmate.world.moveObject(PLAYER, [behind], {speed, keepFacing: true}))
            .catch(this.world.fail);
    }

    stopWalking(): void {
        this.marching = false;
        voxmate.world.stopObject(PLAYER);
    }

    turnBy(degrees: number): void {
        this.setHeading(this.heading + degrees);
    }

    setHeading(degrees: number): void {
        const heading = wrapHeading(degrees);
        if (this.marching)
            this.march(heading).catch(this.world.fail);
        else
            voxmate.world.setObject(PLAYER, {facing: heading});
    }

    private async march(heading: number): Promise<void> {
        this.marching = true;
        const speed = this.world.tuning.walkSpeed;
        const end = await this.world.travel(PLAYER, () => voxmate.world.walkObject(PLAYER, {heading, speed}));
        if (end)
            this.marching = false;
    }

    private async goTo(target: IWorldPoint, stopShort: number = 0): Promise<WalkOutcome> {
        const {map, routes, tuning: {walkSpeed: speed}} = this.world;
        const from = this.world.player();
        const result = routes.find(from, target, door => map.isDoorOpen(door));

        // Where no way leads, the player walks straight at it, and the wall in between speaks for itself.
        const way = result.route ? result.route.points : [{x: target.x, y: target.y}];
        const path = result.found && stopShort > 0 ? shorten([from, ...way], stopShort) : way;

        this.marching = false;
        const end = await this.world.travel(PLAYER, () => voxmate.world.moveObject(PLAYER, path, {speed}));
        if (!end || end.reason === "stopped")
            return {reason: "stopped"};

        // A door can have closed since they set off, and then it is what they bump into.
        const blocked = end.reason === "blocked";
        const door = blocked ? map.doors.find(({id}) => id === end.wall)?.id : "door" in result ? result.door : null;
        if (door)
            return {reason: "closed_door", door};
        return blocked ? {reason: "blocked", wall: end.wall!} : {reason: "arrived"};
    }

    // endregion

    // region Using things

    async interactNearby(): Promise<void> {
        const [nearest] = this.getNearbyInteractables();
        if (nearest)
            await this.interact(nearest);
        else
            this.say("Nothing is within reach.");
    }

    async interactWith(id: string): Promise<void> {
        if (id === PLAYER)
            return this.stopWalking();

        const target = this.interactable(id);
        if (this.isWithinReach(target))
            return this.interact(target);

        const outcome = await this.goTo(target, ARMS_LENGTH);
        if (outcome.reason === "stopped")
            return;

        const now = this.interactable(id);
        if (this.isWithinReach(now))
            await this.interact(now);
        else if (outcome.reason === "closed_door")
            this.sayClosed(outcome.door);
        else if (outcome.reason === "arrived")
            this.say(`${now.name} has moved on.`);
    }

    openMenu(): Promise<void> {
        return this.host.openMenu();
    }

    say(text: string): void {
        this.host.say(text);
    }

    // The player stops for it, so that they do not walk on when a conversation is over.
    private async interact(target: IInteractable): Promise<void> {
        this.stopWalking();
        await this.host.onInteract(target);
    }

    private sayClosed(door: string) {
        this.say(`${withArticle(this.world.map.door(door).name)} is closed.`);
    }

    // endregion

    // region Reading the world

    // What is within reach, the nearest first.
    getNearbyInteractables(): IInteractable[] {
        return this.interactables().filter(each => this.isWithinReach(each)).sort((a, b) => a.distance - b.distance);
    }

    getExploreRegions(viewport: IViewport, view: "overview" | "local"): IExploreRegion[] {
        const {map} = this.world;
        const player = this.world.player();
        return view === "overview"
            ? drawOverview(viewport, map, player)
            : drawSurroundings(viewport, map, player, this.interactables());
    }

    describePosition(): string {
        const outOfReach = this.interactables().filter(each => !this.isWithinReach(each));
        return describePosition(this.world.map, this.world.player(), this.getNearbyInteractables(), outOfReach);
    }

    private interactables(): IInteractable[] {
        const {map, villagers, things} = this.world;
        const player = this.world.player();
        const describe = (kind: IInteractable["kind"], {id, name}: { id: string, name: string }, {x, y}: IWorldPoint) =>
            ({kind, id, name, x, y, distance: distanceFrom(player, {x, y})});
        return [
            ...villagers.map(villager => describe("villager", villager, this.world.villager(villager.id))),
            ...map.doors.map(door => describe("door", door, nearestOn(door.line, player))),
            ...things.map(thing => describe("thing", thing, thing))
        ];
    }

    private interactable(id: string): IInteractable {
        return this.interactables().find(each => each.id === id)!;
    }

    // Nobody reaches through a wall or a closed door.
    private isWithinReach({id, x, y, distance}: IInteractable): boolean {
        const {map, tuning} = this.world;
        if (distance > tuning.reach)
            return false;

        // Not quite up to it, because a door touches the walls beside it.
        const player = this.world.player();
        const way = lineBetween(player, {x: player.x + (x - player.x) * 0.99, y: player.y + (y - player.y) * 0.99});
        return ![...map.walls.filter(({solid}) => solid !== false), ...map.doors.filter(door => !map.isDoorOpen(door.id))]
            .some(barrier => barrier.id !== id && crossingOf(way, barrier.line) !== null);
    }

    // endregion
}

// Ends before the last point, but still on the way to it from the point before, where nothing is in between.
function shorten(points: IWorldPoint[], meters: number): IWorldPoint[] {
    const [corner, end] = points.slice(-2);
    const left = Math.max(distanceFrom(corner, end) - meters, 0);
    return [...points.slice(1, -1), pointAhead(corner, bearingOf(corner, end), left)];
}
