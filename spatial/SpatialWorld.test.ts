import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldSourceOptions} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {FakeWorld} from "./fakeWorld";
import {ISpatialWorldOptions, SpatialWorld} from "./SpatialWorld";
import {IDaySpec, ILineSpec, ISoundSpec, ITimers, IWorldMapSpec, SpatialEvent} from "./types";

const LINE_MS = 2000;
const PHASE_MS = 60_000;

// The Tavern is north of the green, and its only door faces it.
const MAP: IWorldMapSpec = {
    name: "Village", bounds: [-20, -20, 30, 30], floor: "grass",
    walls: [
        {id: "south_west", line: [0, 10, 4, 10], material: "wood"},
        {id: "south_east", line: [5.5, 10, 10, 10], material: "wood"},
        {id: "east", line: [10, 10, 10, 20], material: "wood"},
        {id: "north", line: [10, 20, 0, 20], material: "wood"},
        {id: "west", line: [0, 20, 0, 10], material: "wood"}
    ],
    doors: [{id: "tavern_door", name: "Tavern door", line: [4, 10, 5.5, 10], material: "wood", open: true}],
    rooms: [{id: "tavern", name: "Tavern", rect: [0, 10, 10, 20], floor: "planks"}],
    areas: [],
    landmarks: [
        {id: "fountain", name: "Fountain", x: -8, y: 0, sound: "core/water.ogg", refDistance: 8},
        {id: "church", name: "Church", x: 35, y: 35, sound: "core/bell.ogg", refDistance: 20}
    ],
    marks: [
        {id: "bar", x: 5, y: 17, facing: 180},
        {id: "hearth", x: 4.75, y: 17},
        {id: "green", x: 5, y: 2, facing: 90}
    ]
};

const SOUNDS: ISoundSpec = {
    footsteps: {grass: "boot/grass.ogg", planks: "boot/planks.ogg"},
    doorOpen: "core/open.ogg", doorClose: "core/close.ogg", bump: "core/bump.ogg",
    bell: "core/bell.ogg", bellLandmark: "church"
};

function line(id: string, speaker: string = "garrick"): ILineSpec {
    return {id, speaker, text: id, recording: `voices/${id}.ogg`};
}

// Marta walks to the green and back, which takes her 10.7 seconds each way. She is at the door after 5.
const DAY: IDaySpec = {
    start: {marta: "bar", garrick: "hearth"},
    phases: [{
        id: "morning", name: "Morning", durationMs: PHASE_MS,
        walks: [{villager: "marta", at: 1000, to: "green"}],
        scenes: [{
            id: "secret", at: 20_000, cast: {garrick: "hearth"}, requiresHidden: true,
            lines: [line("small_talk"), line("confession")], cover: [line("weather")],
            clue: {id: "late_stroke", line: "confession"}
        }]
    }, {
        id: "noon", name: "Noon", durationMs: PHASE_MS,
        walks: [{villager: "marta", at: 1000, to: "bar"}],
        scenes: [{id: "chat", at: 30_000, cast: {marta: "bar"}, lines: [line("greeting", "marta")]}]
    }]
};

// South of the door and 9 meters from Garrick, who is within hearing only while it is open.
const LISTENING_SPOT = {x: 4.75, y: 8};

const assets = {prefetch: vi.fn(), ensure: vi.fn()};

let world: FakeWorld;
let village: SpatialWorld;
let events: SpatialEvent[];
let felt: string[];
let failures: unknown[];

const timers: ITimers = {
    setTimeout(fn, ms) {
        const handle = setTimeout(() => {
            try {
                fn();
            } catch (error) {
                failures.push(error);
            }
        }, ms);
        return () => clearTimeout(handle);
    }
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    world = engine.world = new FakeWorld();
    world.durationOf = () => LINE_MS;
    felt = [];
    failures = [];
    engine.audio.haptic = (cue: string) => felt.push(cue);
    assets.prefetch.mockReset().mockResolvedValue(undefined);
    assets.ensure.mockReset().mockResolvedValue(undefined);
    build();
});

afterEach(() => {
    village.stop();
    vi.restoreAllMocks();
});

function build(options: Partial<ISpatialWorldOptions> = {}) {
    events = [];
    village = new SpatialWorld({
        map: MAP,
        villagers: [
            {id: "marta", name: "Marta", voice: "cast:woman_warm"},
            {id: "garrick", name: "Garrick", voice: "cast:man_gruff"}
        ],
        day: DAY, sounds: SOUNDS, durations: () => LINE_MS,
        prefetch: phase => [`from phase ${phase}`],
        player: LISTENING_SPOT,
        timers, assets, synthesize: null,
        ...options
    });
    village.watch(event => events.push(event));
}

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

function eventsOf<T extends SpatialEvent["type"]>(...types: T[]): SpatialEvent[] {
    return events.filter(({type}) => types.includes(type as T));
}

function soundOf(source: string): string | undefined {
    const playing = world.sources.get(source);
    return playing && world.clips.get(playing.clipId)!.asset;
}

// Where an effect was played, once for each time.
function placesOf(sound: string): IWorldSourceOptions[] {
    return world.called("createSource")
        .filter(([, clipId]) => world.clips.get(clipId)?.asset === `~${sound}`)
        .map(([, , options]) => options);
}

// Makes a sound fail, some time after it was asked for. Null mends it.
function breakSound(sound: string, reason: string | null) {
    assets.ensure.mockImplementation((asset: string) => new Promise<void>((resolve, reject) =>
        setTimeout(() => asset === sound && reason !== null ? reject(reason) : resolve(), 10)));
}

function heldBack(sound: string): ControllablePromise<void> {
    const arrival = new ControllablePromise<void>();
    assets.ensure.mockImplementation((asset: string) => asset === sound ? arrival : Promise.resolve());
    return arrival;
}

describe("starting", () => {

    test("puts everyone where the day begins, and the ears on the player", async () => {
        await village.start();

        expect(world.called("attachListener")).toEqual([["player"]]);
        expect(village.player()).toEqual({...LISTENING_SPOT, facing: 0});
        expect(village.villager("marta")).toEqual({x: 5, y: 17, facing: 180, moving: false});
    });

    test("tells which room the player begins in", async () => {
        build({player: {x: 5, y: 15}});
        await village.start();
        expect(eventsOf("entered_room")).toEqual([{type: "entered_room", place: "tavern", name: "Tavern"}]);
    });

    test("lets walls stop the player and nobody else", async () => {
        await village.start();

        expect(world.objects.get("player")!.solid).toBe(true);
        expect(world.objects.get("marta")!.solid).toBe(false);
    });

    test("leaves out only the first bell if the game has let one ring already", async () => {
        await village.start(0, 2, {bell: false});
        expect(eventsOf("phase_started")).toEqual([{type: "phase_started", phase: "morning", index: 0, day: 2}]);
        expect(placesOf("core/bell.ogg")).toEqual([]);

        await village.waitForBell();
        expect(placesOf("core/bell.ogg")).toHaveLength(1);
    });

    test("rings the bell from its tower and tells which phase has begun", async () => {
        await village.start();

        expect(placesOf("core/bell.ogg")).toEqual([expect.objectContaining({x: 35, y: 35, refDistance: 20})]);
        expect(eventsOf("phase_started")).toEqual([{type: "phase_started", phase: "morning", index: 0, day: 1}]);
    });

    test("goes on in the phase and on the day of a saved game", async () => {
        await village.start(1, 3);

        expect(village.villager("marta")).toMatchObject({x: 5, y: 2});
        expect(assets.prefetch.mock.calls).toEqual([[["from phase 1"]]]);
        expect(eventsOf("phase_started")).toEqual([{type: "phase_started", phase: "noon", index: 1, day: 3}]);
    });

    test("waits for the sounds that every phase needs, and can try again", async () => {
        breakSound("core/water.ogg", "offline");
        const started = village.start();
        await pass(100);
        expect(events).toEqual([{type: "phase_failed", reason: "offline"}]);

        breakSound("core/water.ogg", null);
        village.retryPhase();
        await pass(100);
        await started;
        expect(eventsOf("phase_started")).toHaveLength(1);
        expect(world.isPlaying("landmark:fountain")).toBe(true);
    });
});

describe("people walking", () => {

    test("a villager makes a whole walk with one call, and turns where their mark says", async () => {
        await village.start();
        await pass(11_800);

        expect(world.called("moveObject")).toEqual([["marta", [{x: 5, y: 2}], {speed: 1.4}]]);
        expect(village.villager("marta")).toEqual({x: 5, y: 2, facing: 90, moving: false});
    });

    test("the game and the touch map hear of a villager who sets off", async () => {
        await village.start();
        expect(eventsOf("villager_walks")).toEqual([]);

        await pass(11_800);
        expect(eventsOf("villager_walks")).toEqual([{type: "villager_walks", villager: "marta"}]);
        expect(eventsOf("villager_arrived").pop()).toEqual({type: "villager_arrived", villager: "marta", mark: "green"});
    });

    test("a villager keeps the direction they came in at a mark that names none", async () => {
        await village.start();
        village.walk("marta", "hearth");
        await pass(500);

        expect(village.villager("marta").facing).toBeCloseTo(270);
    });

    test("the way tells how long it takes and when each door is passed", async () => {
        await village.start();
        const {durationMs, doors} = village.walk("marta", "green");

        expect(durationMs).toBeCloseTo(15 / 1.4 * 1000);
        expect(doors).toEqual([{id: "tavern_door", atMs: expect.closeTo(5000)}]);
    });

    test("a door that the player has closed neither stops a villager nor opens for the player", async () => {
        await village.start();
        village.map.setDoorOpen("tavern_door", false);
        world.forget();

        await pass(6100);
        expect(placesOf("core/open.ogg")).toEqual([expect.objectContaining({x: 4.75, y: 10})]);
        expect(placesOf("core/close.ogg")).toEqual([]);

        world.emit({type: "leave", object: "marta", area: "door:tavern_door"});
        expect(placesOf("core/close.ogg")).toEqual([expect.objectContaining({x: 4.75, y: 10})]);

        await pass(5700);
        expect(village.villager("marta")).toMatchObject({x: 5, y: 2, moving: false});
        expect(placesOf("core/close.ogg")).toHaveLength(1);
        expect(village.map.isDoorOpen("tavern_door")).toBe(false);
        expect(world.called("setWallEnabled")).toEqual([]);
    });

    test("a villager who stays in the doorway closes the door when they arrive", async () => {
        await village.start();
        village.map.setDoorOpen("tavern_door", false);
        world.forget();
        await pass(11_800);

        expect(placesOf("core/close.ogg")).toHaveLength(1);
    });

    test("an open door makes no sound when a villager walks through", async () => {
        await village.start();
        await pass(11_800);

        expect(placesOf("core/open.ogg")).toEqual([]);
        expect(placesOf("core/close.ogg")).toEqual([]);
    });

    test("steps are heard for as long as a villager walks, and follow the floor", async () => {
        await village.start();
        expect(soundOf("steps:marta")).toBeUndefined();

        await pass(1000);
        expect(soundOf("steps:marta")).toBe("~boot/planks.ogg");

        // Marta is on the threshold to the millimeter.
        await pass(5000);
        world.emit({type: "leave", object: "marta", area: "tavern"});
        expect(soundOf("steps:marta")).toBe("~boot/grass.ogg");

        await pass(5800);
        expect(soundOf("steps:marta")).toBeUndefined();
    });

    test("a player who steps back over the doorstep is heard on the floor behind them", async () => {
        await village.start();
        world.put("player", 4.75, 10.6, 0);
        village.controller.stepBack();
        expect(soundOf("steps:player")).toBe("~boot/planks.ogg");

        await pass(200);
        world.emit({type: "leave", object: "player", area: "tavern"});
        expect(soundOf("steps:player")).toBe("~boot/grass.ogg");
    });

    test("an invisible player makes no steps", async () => {
        build({player: {...LISTENING_SPOT, visible: false}});
        await village.start();
        village.controller.walkForward();
        await pass(100);
        expect(soundOf("steps:player")).toBeUndefined();

        village.visible = true;
        expect(soundOf("steps:player")).toBe("~boot/grass.ogg");

        village.visible = false;
        expect(soundOf("steps:player")).toBeUndefined();
        expect(eventsOf("form_changed")).toEqual([
            {type: "form_changed", visible: true}, {type: "form_changed", visible: false}
        ]);
    });

    test("an engine that breaks down does not go unnoticed", async () => {
        await village.start();
        world.moveObject = () => Promise.reject("the world has stopped");
        await pass(1000);
        await pass(1);

        expect(failures).toEqual(["the world has stopped"]);
    });
});

describe("what the engine reports", () => {

    beforeEach(async () => {
        await village.start();
        events.length = 0;
    });

    test("a bump is felt, heard from the wall and passed on", () => {
        world.emit({type: "bump", object: "player", wall: "south_west", x: 2, y: 9.7});

        expect(felt).toEqual(["wall_bump"]);
        expect(placesOf("core/bump.ogg")).toEqual([expect.objectContaining({x: 2, y: 10})]);
        expect(events).toEqual([{type: "wall_bump", wall: "south_west", x: 2, y: 9.7}]);
    });

    test("a closed door and the edge of the map are walls too", () => {
        world.emit({type: "bump", object: "player", wall: "tavern_door", x: 5, y: 9.7});
        world.emit({type: "bump", object: "player", wall: "edge.north", x: 5, y: 29.7});

        expect(eventsOf("wall_bump")).toHaveLength(2);
        expect(placesOf("core/bump.ogg")).toEqual([
            expect.objectContaining({x: 5, y: 10}), expect.objectContaining({x: 5, y: 30})
        ]);
    });

    test("a player who sets off against a wall they already touch is told of it", async () => {
        village.controller.walkForward();
        world.finishWalk("player", {reason: "blocked", wall: "south_west"});
        await pass(0);

        expect(felt).toEqual(["wall_bump"]);
        expect(events).toEqual([
            {type: "wall_bump", wall: "south_west", ...LISTENING_SPOT}, {type: "stopped"}
        ]);
    });

    test("a bump that ends the walk is reported once", async () => {
        village.controller.walkForward();
        world.emit({type: "bump", object: "player", wall: "south_west", x: 2, y: 9.7});
        world.finishWalk("player", {reason: "blocked", wall: "south_west"});
        await pass(0);

        expect(eventsOf("wall_bump")).toHaveLength(1);
        expect(eventsOf("stopped")).toHaveLength(1);
    });

    test("a doorway is felt on the way in, and rooms are named both ways", () => {
        world.emit({type: "enter", object: "player", area: "door:tavern_door"});
        world.emit({type: "enter", object: "player", area: "tavern"});
        world.emit({type: "leave", object: "player", area: "door:tavern_door"});
        world.emit({type: "leave", object: "player", area: "tavern"});

        expect(felt).toEqual(["door_threshold"]);
        expect(events).toEqual([
            {type: "door_threshold", door: "tavern_door"},
            {type: "entered_room", place: "tavern", name: "Tavern"},
            {type: "left_room", place: "tavern", name: "Tavern"}
        ]);
    });

    test("where villagers go is not reported", () => {
        world.emit({type: "enter", object: "marta", area: "door:tavern_door"});
        world.emit({type: "leave", object: "marta", area: "tavern"});

        expect(felt).toEqual([]);
        expect(events).toEqual([]);
    });

    test("a door that opens or closes lets people through or not, and is heard", () => {
        world.forget();
        village.map.setDoorOpen("tavern_door", false);
        village.map.setDoorOpen("tavern_door", true);

        expect(world.called("setWallEnabled")).toEqual([["tavern_door", true], ["tavern_door", false]]);
        expect(placesOf("core/close.ogg")).toEqual([expect.objectContaining({x: 4.75, y: 10})]);
        expect(placesOf("core/open.ogg")).toEqual([expect.objectContaining({x: 4.75, y: 10})]);
        expect(events).toEqual([
            {type: "door_changed", door: "tavern_door", open: false},
            {type: "door_changed", door: "tavern_door", open: true}
        ]);
    });

    test("nobody hears of anything after they stop watching", () => {
        const handler = vi.fn();
        village.watch(handler)();
        village.visible = false;

        expect(handler).not.toHaveBeenCalled();
    });
});

describe("scenes", () => {

    const CONFESSION_AT = 20_000 + LINE_MS + 350;

    test("an invisible player who hears the key line finds its clue", async () => {
        build({player: {...LISTENING_SPOT, visible: false}});
        await village.start();
        await pass(CONFESSION_AT + LINE_MS + 10);

        expect(eventsOf("clue_discovered", "scene_interrupted"))
            .toEqual([{type: "clue_discovered", clue: "late_stroke", scene: "secret"}]);
    });

    test("a door that closes in the middle of the key line keeps the clue back, though nobody moves", async () => {
        build({player: {...LISTENING_SPOT, visible: false}});
        await village.start();
        await pass(CONFESSION_AT + LINE_MS / 2);
        village.map.setDoorOpen("tavern_door", false);
        await pass(LINE_MS);

        expect(eventsOf("clue_discovered")).toEqual([]);
    });

    test("a player who walks away in the middle of the key line misses the clue", async () => {
        build({player: {...LISTENING_SPOT, facing: 180, visible: false}});
        await village.start();
        await pass(CONFESSION_AT + 200);
        village.controller.walkForward();
        await pass(LINE_MS);

        expect(eventsOf("clue_discovered")).toEqual([]);
    });

    test("a visible player interrupts a secret and hears small talk instead", async () => {
        await village.start();
        await pass(20_010);

        expect(eventsOf("scene_interrupted")).toEqual([{type: "scene_interrupted", scene: "secret"}]);
        expect(world.isPlaying("voice:weather")).toBe(true);
        expect(world.isPlaying("voice:small_talk")).toBe(false);
    });

    test("a player who becomes visible during the key line interrupts at once", async () => {
        build({player: {...LISTENING_SPOT, visible: false}});
        await village.start();
        await pass(CONFESSION_AT + 200);
        village.visible = true;

        expect(eventsOf("scene_interrupted")).toHaveLength(1);
    });

    test("a scene that cannot go on does not go unnoticed", async () => {
        await village.start();
        await pass(15_000);
        world.createSource = () => {
            throw new Error("a world holds at most 256 sources");
        };
        await pass(5010);

        expect(failures).toEqual([new Error("a world holds at most 256 sources")]);
    });
});

describe("pausing", () => {

    test("holds a scene where it is while the landmarks play on", async () => {
        build({player: {...LISTENING_SPOT, visible: false}});
        await village.start();
        await pass(20_500);
        const release = village.pause();
        const pausedAt = village.clock.now();
        await pass(40_000);

        expect(village.clock.now()).toBe(pausedAt);
        expect(world.isPlaying("voice:small_talk")).toBe(false);
        expect(world.isPlaying("landmark:fountain")).toBe(true);

        release();
        expect(world.isPlaying("voice:small_talk")).toBe(true);
        expect(world.getSourceTime("voice:small_talk")).toBe(500);
        await pass(LINE_MS - 500 + 350);
        expect(world.isPlaying("voice:confession")).toBe(true);
    });

    test("holds everyone on their way, and they arrive later by as much", async () => {
        await village.start();
        village.controller.walkForward();
        await pass(3000);
        const [player, marta] = [village.player(), village.villager("marta")];
        const release = village.pause();
        await pass(40_000);

        expect(village.player()).toEqual(player);
        expect(village.villager("marta")).toMatchObject({x: marta.x, y: marta.y, moving: false});

        release();
        await pass(1000);
        expect(village.player().y).toBeCloseTo(player.y + 3);
        expect(village.villager("marta").y).toBeCloseTo(marta.y - 1.4);
    });

    test("ends only with the last of several pauses", async () => {
        await village.start();
        const [first, second] = [village.pause(), village.pause()];
        first();
        first();
        expect(world.getObjects().every(({paused}) => paused)).toBe(true);
        expect(village.clock.held).toBe(true);

        second();
        expect(world.getObjects().some(({paused}) => paused)).toBe(false);
        expect(village.clock.held).toBe(false);
    });

    test("keeps a villager who is sent off meanwhile from moving", async () => {
        await village.start();
        const release = village.pause();
        village.walk("marta", "green");
        await pass(5000);
        expect(village.villager("marta")).toMatchObject({x: 5, y: 17});
        expect(world.isPlaying("steps:marta")).toBe(false);

        release();
        await pass(500);
        expect(village.villager("marta").y).toBeCloseTo(17 - 0.7);
        expect(world.isPlaying("steps:marta")).toBe(true);
    });

    test("before the start holds everyone who appears", async () => {
        const release = village.pause();
        const started = village.start();
        expect(world.getObjects().every(({paused}) => paused)).toBe(true);

        release();
        await started;
        expect(world.getObjects().some(({paused}) => paused)).toBe(false);
    });

    test("can be released after the end of the game", async () => {
        await village.start();
        const release = village.pause();
        village.stop();

        expect(release).not.toThrow();
    });
});

describe("from phase to phase", () => {

    const NEXT = "voices/greeting.ogg";

    test("the next voices load without a sound while the current phase plays", async () => {
        await village.start();
        events.length = 0;
        expect(assets.ensure.mock.calls.filter(([asset]) => asset === NEXT)).toEqual([[NEXT, {loadingSound: false}]]);

        await pass(PHASE_MS);
        expect(eventsOf("phase_started", "phase_waiting"))
            .toEqual([{type: "phase_started", phase: "noon", index: 1, day: 1}]);
    });

    test("voices that are still on their way hold the story, but not the landmarks", async () => {
        const arrival = heldBack(NEXT);
        await village.start();
        events.length = 0;
        await pass(PHASE_MS + 5000);

        expect(eventsOf("phase_waiting")).toHaveLength(1);
        expect(village.clock.held).toBe(true);
        expect(world.isPlaying("landmark:fountain")).toBe(true);
        expect(assets.ensure).toHaveBeenLastCalledWith(NEXT); // with the loading sound

        arrival.resolve();
        await pass(0);
        expect(events[events.length - 1]).toEqual({type: "phase_started", phase: "noon", index: 1, day: 1});
        expect(village.clock.held).toBe(false);
    });

    test("voices that cannot be had are asked for again until they come", async () => {
        breakSound(NEXT, "offline");
        void village.start();
        await pass(100);
        events.length = 0;
        await pass(PHASE_MS + 5000);
        expect(eventsOf("phase_waiting", "phase_failed")).toEqual([
            {type: "phase_waiting"}, {type: "phase_failed", reason: "offline"}
        ]);

        breakSound(NEXT, "unavailable");
        village.retryPhase();
        await pass(100);
        expect(eventsOf("phase_failed")).toHaveLength(2);
        expect(events[events.length - 1]).toEqual({type: "phase_failed", reason: "unavailable"});

        breakSound(NEXT, null);
        village.retryPhase();
        await pass(100);
        expect(events[events.length - 1]).toMatchObject({type: "phase_started", phase: "noon"});
        expect(failures).toEqual([]);
    });

    test("waiting for the bell ends the scenes and puts everyone where the next phase begins", async () => {
        await village.start();
        await pass(20_500);
        await village.waitForBell();

        expect(world.isPlaying("voice:weather")).toBe(false);
        expect(village.villager("marta")).toEqual({x: 5, y: 2, facing: 90, moving: false});
        expect(village.schedule.phase).toBe(1);
        expect(village.clock.now()).toBe(PHASE_MS);
    });

    test("a villager who is put elsewhere on their way does not walk on, and is no longer heard", async () => {
        await village.start();
        await pass(3000);
        await village.waitForBell();
        await pass(500);

        expect(village.villager("marta")).toMatchObject({x: 5, y: 2, moving: false});
        expect(soundOf("steps:marta")).toBeUndefined();
    });
});

describe("stopping", () => {

    test("leaves nothing behind in the middle of everything", async () => {
        await village.start();
        await pass(20_500);
        village.controller.walkForward();
        await pass(100);
        village.stop();
        events.length = 0;
        world.emit({type: "enter", object: "player", area: "tavern"});
        await pass(0);

        expect(world.sources.size).toBe(0);
        expect(world.clips.size).toBe(0);
        expect(world.objects.size).toBe(0);
        expect(world.walls.size).toBe(0);
        expect(events).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("ends a start that is still waiting for its sounds", async () => {
        const arrival = heldBack("core/water.ogg");
        const started = village.start();
        await pass(0);
        village.stop();
        arrival.resolve();
        await started;

        expect(world.objects.size).toBe(0);
        expect(world.clips.size).toBe(0);
        expect(events).toEqual([]);
    });
});
