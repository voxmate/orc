import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {FakeWorld} from "./fakeWorld";
import {SpatialWorld} from "./SpatialWorld";
import {SpatialWorldController} from "./SpatialWorldController";
import {IExploreRegion, IInteractable, ITimers, IWorldMapSpec, SpatialEvent, WalkOutcome} from "./types";

// The Tavern is north of the green, with its only door facing it. Nobody can get into the vault.
const MAP: IWorldMapSpec = {
    name: "Village", bounds: [-20, -20, 30, 30], floor: "grass",
    walls: [
        {id: "south_west", line: [0, 10, 4, 10], material: "wood"},
        {id: "south_east", line: [5.5, 10, 10, 10], material: "wood"},
        {id: "east", line: [10, 10, 10, 20], material: "wood"},
        {id: "north_east", line: [10, 20, 6, 20], material: "wood"},
        {id: "back_window", line: [6, 20, 3, 20], material: "glass", window: "Back window"},
        {id: "north_west", line: [3, 20, 0, 20], material: "wood"},
        {id: "west", line: [0, 20, 0, 10], material: "wood"},
        {id: "vault_south", line: [-15, 20, -12, 20], material: "concrete"},
        {id: "vault_east", line: [-12, 20, -12, 23], material: "concrete"},
        {id: "vault_north", line: [-12, 23, -15, 23], material: "concrete"},
        {id: "vault_west", line: [-15, 23, -15, 20], material: "concrete"},
        {id: "fence", line: [18, -10, 24, -4], material: "brick"}
    ],
    doors: [{id: "tavern_door", name: "Tavern door", line: [4, 10, 5.5, 10], material: "wood", open: true}],
    rooms: [{id: "tavern", name: "Tavern", rect: [0, 10, 10, 20], floor: "planks"}],
    areas: [{id: "green", name: "Village green", corners: [[-15, -15], [15, -15], [15, 5], [-15, 5]]}],
    landmarks: [
        {id: "fountain", name: "Fountain", x: -8, y: 0, sound: "water.ogg"},
        {id: "church", name: "Church", x: 35, y: 35, sound: "chimes.ogg"}
    ],
    marks: [{id: "green", x: 5, y: 2}, {id: "hearth", x: 4.75, y: 17}]
};

let world: FakeWorld;
let village: SpatialWorld;
let controller: SpatialWorldController;
let events: SpatialEvent[];
let said: string[];
let used: IInteractable[];

const timers: ITimers = {
    setTimeout(fn, ms) {
        const handle = setTimeout(fn, ms);
        return () => clearTimeout(handle);
    }
};

beforeEach(async () => {
    vi.useFakeTimers();
    world = engine.world = new FakeWorld();
    village = new SpatialWorld({
        map: MAP,
        villagers: [
            {id: "marta", name: "Marta", voice: "cast:woman_warm"},
            {id: "garrick", name: "Garrick", voice: "cast:man_gruff"}
        ],
        things: [{id: "board", name: "Notice board", x: -10, y: -10}],
        day: {
            start: {marta: "green", garrick: "hearth"},
            phases: [{id: "day", name: "Day", durationMs: 600_000, walks: [], scenes: []}]
        },
        sounds: {
            footsteps: {grass: "grass.ogg", planks: "planks.ogg"},
            doorOpen: "open.ogg", doorClose: "close.ogg", bump: "bump.ogg", bell: "bell.ogg"
        },
        durations: () => 1000,
        prefetch: () => [],
        player: {x: 5, y: -6},
        timers,
        assets: {prefetch: async () => undefined, ensure: async () => undefined},
        synthesize: null
    });
    controller = village.controller;

    said = [];
    used = [];
    controller.serve({
        onInteract: async target => void used.push(target),
        openMenu: async () => void said.push("menu"),
        say: text => void said.push(text)
    });
    await village.start();

    events = [];
    village.watch(event => events.push(event));
    world.forget();
});

afterEach(() => village.stop());

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

function stand(x: number, y: number, facing: number = 0) {
    world.put("player", x, y, facing);
}

function stops(): number {
    return events.filter(({type}) => type === "stopped").length;
}

function lastPoint(): { x: number, y: number } {
    const [[, path]] = world.called("moveObject").slice(-1);
    return path[path.length - 1];
}

// Long enough for any walk on this map.
async function arrive(walk: Promise<WalkOutcome>): Promise<WalkOutcome> {
    await pass(30_000);
    return walk;
}

describe("walking", () => {

    test("goes the way the player faces until they stop", async () => {
        stand(5, -6, 90);
        controller.walkForward();
        await pass(2000);
        expect(world.called("walkObject")).toEqual([["player", {heading: 90, speed: 3}]]);
        expect(controller.walking).toBe(true);
        expect(controller.anyoneMoving).toBe(true);

        controller.stopWalking();
        await pass(2000);
        expect(village.player().x).toBeCloseTo(11);
        expect(controller.walking).toBe(false);
        expect(stops()).toBe(1);
    });

    test("turning on the way changes the direction and is not a stop", async () => {
        controller.walkForward();
        await pass(500);
        controller.turnBy(45);
        await pass(500);
        controller.turnBy(45);
        await pass(500);

        expect(world.called("walkObject").map(([, {heading}]) => heading)).toEqual([0, 45, 90]);
        expect(controller.heading).toBe(90);
        expect(controller.walking).toBe(true);
        expect(stops()).toBe(0);
        expect(world.called("createSource").filter(([id]) => id === "steps:player")).toHaveLength(1);

        controller.stopWalking();
        await pass(0);
        expect(stops()).toBe(1);
    });

    test("turning on the spot only turns", () => {
        controller.turnBy(-45);
        expect(controller.heading).toBe(315);
        controller.setHeading(370);
        expect(controller.heading).toBe(10);
        expect(world.called("walkObject")).toEqual([]);
    });

    test("turning right after stopping does not set off again", async () => {
        controller.walkForward();
        await pass(500);
        controller.stopWalking();
        controller.turnBy(45);
        await pass(0);

        expect(world.called("walkObject")).toHaveLength(1);
        expect(controller.walking).toBe(false);
    });

    test("turning after a wall has ended the walk does not set off again", async () => {
        controller.walkForward();
        world.finishWalk("player", {reason: "blocked", wall: "south_west"});
        await pass(0);
        controller.turnBy(45);

        expect(world.called("walkObject")).toHaveLength(1);
    });

    test("turning on the way to a place does not leave the way", async () => {
        const walk = controller.walkTo(5, 0);
        await pass(500);
        controller.turnBy(90);

        expect(world.called("walkObject")).toEqual([]);
        expect(await arrive(walk)).toEqual({reason: "arrived"});
    });

    test("a step back goes one meter west when facing east, and still faces east", async () => {
        stand(5, -6, 90);
        controller.stepBack();
        await pass(1000);

        const {x, y, facing} = village.player();
        expect(x).toBeCloseTo(4);
        expect(y).toBeCloseTo(-6);
        expect(facing).toBe(90);
        expect(world.called("moveObject")).toHaveLength(1);
        expect(stops()).toBe(1);
    });

    test("nobody steps back while they walk", async () => {
        controller.walkForward();
        await pass(500);
        controller.stepBack();

        expect(world.called("moveObject")).toEqual([]);
    });
});

describe("walking to a place", () => {

    test("leads round the building and in through its door", async () => {
        stand(5, 25);
        const outcome = await arrive(controller.walkTo(5, 15));

        expect(outcome).toEqual({reason: "arrived"});
        expect(world.called("moveObject")).toHaveLength(1);
        const [[, path, options]] = world.called("moveObject");
        expect(path.length).toBeGreaterThan(3);
        expect(options).toEqual({speed: 3});
        expect(village.player()).toMatchObject({x: 5, y: 15});
        expect(said).toEqual([]);
    });

    test("ends in front of a closed door, and the player is told", async () => {
        village.map.setDoorOpen("tavern_door", false);
        const outcome = await arrive(controller.walkTo(5, 15));

        expect(outcome).toEqual({reason: "closed_door", door: "tavern_door"});
        expect(village.player().x).toBeCloseTo(4.75);
        expect(village.player().y).toBeCloseTo(9.5);
        expect(said).toEqual(["The Tavern door is closed."]);
    });

    test("tells of a door that closes on the way", async () => {
        const walk = controller.walkTo(5, 15);
        await pass(1000);
        village.map.setDoorOpen("tavern_door", false);
        world.finishWalk("player", {reason: "blocked", wall: "tavern_door"});

        expect(await arrive(walk)).toEqual({reason: "closed_door", door: "tavern_door"});
        expect(said).toEqual(["The Tavern door is closed."]);
    });

    test("goes straight at a place that no way leads to, up to the wall around it", async () => {
        const walk = controller.walkTo(-13.5, 21.5);
        await pass(1000);
        expect(world.called("moveObject")).toEqual([["player", [{x: -13.5, y: 21.5}], {speed: 3}]]);

        world.finishWalk("player", {reason: "blocked", wall: "vault_south"});
        expect(await arrive(walk)).toEqual({reason: "blocked", wall: "vault_south"});
        expect(said).toEqual([]);
    });

    test("ends early for a player who stops or goes elsewhere", async () => {
        const first = controller.walkTo(5, 15);
        await pass(500);
        const second = controller.walkTo(-10, 0);
        expect(await first).toEqual({reason: "stopped"});
        expect(stops()).toBe(0);

        controller.walkForward();
        expect(await second).toEqual({reason: "stopped"});
        expect(controller.walking).toBe(true);

        const third = controller.walkTo(5, 0);
        await pass(500);
        controller.stopWalking();
        expect(await third).toEqual({reason: "stopped"});
        expect(stops()).toBe(1);
    });
});

describe("using things", () => {

    test("somebody within reach is spoken to at once", async () => {
        stand(5, 0.5);
        await controller.interactWith("marta");

        expect(used).toEqual([{kind: "villager", id: "marta", name: "Marta", x: 5, y: 2, distance: 1.5}]);
        expect(world.called("moveObject")).toEqual([]);
    });

    test("the player walks up to somebody further away, and stops an arm's length before them", async () => {
        const meeting = controller.interactWith("marta");
        await pass(1000);
        expect(used).toEqual([]);
        expect(lastPoint().x).toBeCloseTo(5);
        expect(lastPoint().y).toBeCloseTo(1);

        await pass(2000);
        await meeting;
        expect(used).toMatchObject([{id: "marta"}]);
    });

    test("a villager who has moved on in the meantime is missed", async () => {
        const meeting = controller.interactWith("marta");
        await pass(1000);
        world.put("marta", 5, 17);
        await pass(2000);
        await meeting;

        expect(used).toEqual([]);
        expect(said).toEqual(["Marta has moved on."]);
    });

    test("a villager behind a closed door is out of reach, and the player is told why", async () => {
        village.map.setDoorOpen("tavern_door", false);
        const meeting = controller.interactWith("garrick");
        await pass(30_000);
        await meeting;

        expect(used).toEqual([]);
        expect(said).toEqual(["The Tavern door is closed."]);
    });

    test("a closed door further away is walked up to and used", async () => {
        village.map.setDoorOpen("tavern_door", false);
        const opening = controller.interactWith("tavern_door");
        await pass(30_000);
        await opening;

        expect(used).toMatchObject([{kind: "door", id: "tavern_door"}]);
        expect(village.player().y).toBeLessThan(9.7);
        expect(said).toEqual([]);
    });

    test("nothing happens at the end of a walk that the player breaks off", async () => {
        const meeting = controller.interactWith("marta");
        await pass(500);
        controller.stopWalking();
        await meeting;

        expect(used).toEqual([]);
        expect(said).toEqual([]);
    });

    test("the player's own position stops them", async () => {
        controller.walkForward();
        await pass(500);
        await controller.interactWith("player");
        await pass(0);

        expect(controller.walking).toBe(false);
        expect(used).toEqual([]);
    });

    test("the nearest of all things within reach is used, and the player stops for it", async () => {
        stand(5, 8.5);
        world.put("marta", 5, 7.5);
        controller.walkForward();
        await controller.interactNearby();
        await pass(0);

        expect(used).toMatchObject([{id: "marta"}]);
        expect(controller.walking).toBe(false);
    });

    test("a player with nothing within reach is told so", async () => {
        await controller.interactNearby();

        expect(used).toEqual([]);
        expect(said).toEqual(["Nothing is within reach."]);
    });

    test("what is within reach comes nearest first, and doors count from their nearest point", () => {
        stand(6, 8.8);
        world.put("marta", 6, 7.8);
        world.put("garrick", 6, 7.2);
        const nearby = controller.getNearbyInteractables();

        expect(nearby.map(({id}) => id)).toEqual(["marta", "tavern_door", "garrick"]);
        expect(nearby[1]).toMatchObject({kind: "door", x: 5.5, y: 10});
        expect(nearby[1].distance).toBeCloseTo(1.3);
    });

    test("nobody reaches through a wall or a closed door", () => {
        world.put("garrick", 2, 10.5);
        stand(2, 9.5);
        expect(controller.getNearbyInteractables()).toEqual([]);

        world.put("garrick", 4.75, 10.5);
        stand(4.75, 9.5);
        expect(controller.getNearbyInteractables().map(({id}) => id)).toEqual(["tavern_door", "garrick"]);
        village.map.setDoorOpen("tavern_door", false);
        expect(controller.getNearbyInteractables().map(({id}) => id)).toEqual(["tavern_door"]);
    });

    test("the menu and short remarks go to the activity", async () => {
        await controller.openMenu();
        controller.say("north");

        expect(said).toEqual(["menu", "north"]);
    });
});

describe("saying where the player is", () => {

    test("names the place, the direction, who is beside them and what is next", () => {
        stand(5, 0, 45);
        world.put("marta", 5, 1);

        expect(controller.describePosition())
            .toBe("Village green, facing north-east. Marta is beside you. The Tavern door is 10 meters ahead, to the left.");
    });

    test("tells whether a door within reach is open", () => {
        stand(5, 11.5, 180);
        expect(controller.describePosition())
            .toBe("Tavern, facing south. The Tavern door beside you is open. Garrick is 6 meters behind you.");

        village.map.setDoorOpen("tavern_door", false);
        expect(controller.describePosition()).toContain("The Tavern door beside you is closed.");
    });

    test("gives the map's name outside every place, and never names a place the player is in", () => {
        stand(-5, 7, 270);
        expect(controller.describePosition()).toBe("Village, facing west. The Village green is 2 meters to the left.");

        stand(-8, 0.5, 180);
        expect(controller.describePosition()).toBe("Village green, facing south. The Fountain is beside you.");
    });

    test("stays short in a crowd", () => {
        stand(5, 11.5);
        world.put("marta", 5, 12);
        world.put("garrick", 5, 12.5);
        const [, ...others] = controller.describePosition().split(". ");

        expect(others).toHaveLength(3);
        expect(others[0]).toBe("Marta is beside you");
        expect(others[1]).toBe("Garrick is beside you");
    });
});

describe("the touch map", () => {

    const VIEWPORT = {width: 120, height: 200};
    const FINGERTIP = 7.2;

    function regions(view: "overview" | "local"): IExploreRegion[] {
        return controller.getExploreRegions(VIEWPORT, view);
    }

    function regionOf(id: string, view: "overview" | "local"): IExploreRegion {
        return regions(view).find(region => region.id === id)!;
    }

    function expectBox({x, y, width, height}: IExploreRegion, box: [number, number, number, number]) {
        [x, y, width, height].forEach((value, i) => expect(value).toBeCloseTo(box[i]));
    }

    function expectToFit(all: IExploreRegion[]) {
        for (const {x, y, width, height} of all) {
            expect(Math.min(width, height)).toBeGreaterThanOrEqual(FINGERTIP - 1e-9);
            expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
            expect(x + width).toBeLessThanOrEqual(VIEWPORT.width + 1e-9);
            expect(y + height).toBeLessThanOrEqual(VIEWPORT.height + 1e-9);
        }
    }

    test("the overview shows every place and landmark, and the player on top", () => {
        const all = regions("overview");

        expect(all.map(({id, kind}) => [id, kind])).toEqual([
            ["green", "place"], ["tavern", "place"], ["fountain", "landmark"], ["church", "landmark"], ["player", "you"]
        ]);
        expectToFit(all);
    });

    test("the overview keeps the proportions, with north up", () => {
        const tavern = regionOf("tavern", "overview");

        expectBox(tavern, [48, 64, 24, 24]);
        expect(tavern).toMatchObject({label: "Tavern", target: {x: 5, y: 15}});
        expectBox(regionOf("green", "overview"), [12, 100, 72, 48]);
    });

    test("a landmark outside the map is drawn at its edge, and knows where it really is", () => {
        const church = regionOf("church", "overview");

        expectBox(church, [112.8, 36.4, FINGERTIP, FINGERTIP]);
        expect(church.target).toEqual({x: 35, y: 35});
    });

    test("the local view shows 12 by 20 meters around the player", () => {
        stand(5, 8, 90);
        const all = regions("local");

        expectToFit(all);
        expectBox(regionOf("player", "local"), [56.4, 96.4, FINGERTIP, FINGERTIP]);
        expect(regionOf("player", "local").label).toBe("You, facing east");
        expectBox(regionOf("tavern_door", "local"), [50, 76.4, 15, FINGERTIP]);
        expectBox(regionOf("south_west", "local"), [10, 76.4, 40, FINGERTIP]);
        expectBox(regionOf("west", "local"), [6.4, 0, FINGERTIP, 80]);
        expect(all.map(({id}) => id)).toEqual([
            "south_west", "south_east", "east", "west", "tavern_door", "marta", "garrick", "player"
        ]);
    });

    test("walls are named by what they are made of, windows by their name, and doors with their state", () => {
        stand(5, 22);
        expect(regionOf("back_window", "local")).toMatchObject({kind: "window", label: "Back window", target: {x: 4.5, y: 20}});
        expect(regionOf("north_east", "local")).toMatchObject({kind: "wall", label: "Wooden wall"});
        expect(regionOf("edge.north", "local")).toMatchObject({kind: "wall", label: "Edge of the map"});

        stand(5, 8);
        expect(regionOf("tavern_door", "local")).toMatchObject({kind: "door", label: "Tavern door, open"});
        village.map.setDoorOpen("tavern_door", false);
        expect(regionOf("tavern_door", "local").label).toBe("Tavern door, closed");
    });

    test("a wall leads to its nearest point, however long it is", () => {
        stand(5, 28);

        expect(regionOf("edge.north", "local").target).toEqual({x: 5, y: 30});
    });

    test("people and things nearby lie on top of the walls", () => {
        stand(-9, -8);
        world.put("marta", -9, -7);

        expect(regions("local").map(({id}) => id)).toEqual(["fountain", "board", "marta", "player"]);
        expect(regionOf("board", "local")).toMatchObject({kind: "thing", label: "Notice board", target: {x: -10, y: -10}});
    });

    test("a slanting wall becomes a row of small boxes that keep their names", () => {
        const pieces = () => regions("local").filter(({id}) => id.startsWith("fence#"));
        stand(21, -7);
        const all = pieces();
        expect(all.map(({id}) => id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => `fence#${i}`));
        expect(all.every(({width, height}) => width < 10 && height < 10)).toBe(true);
        expect(all[0].x).toBeLessThan(all[8].x);
        expect(all[0].y).toBeGreaterThan(all[8].y);

        stand(28.3, -7);
        expect(pieces().map(({id}) => id)).toEqual(["fence#7", "fence#8", "fence#9"]);
    });

    test("fits a viewport of any shape", () => {
        const square = {width: 100, height: 100};
        stand(5, 8);
        const [door] = controller.getExploreRegions(square, "local").filter(({kind}) => kind === "door");

        const scale = 100 / Math.sqrt(240);
        expect(door.width).toBeCloseTo(1.5 * scale);
        expect(door.y + door.height / 2).toBeCloseTo(50 - 2 * scale);
    });
});
