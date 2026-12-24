import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {DeregisterFunction} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {FakeWorld} from "./fakeWorld";
import {IPassage, IStage, ScheduleRunner} from "./ScheduleRunner";
import {IDaySpec, IPhaseSpec, ISceneSpec, ITimers, IWalkSpec} from "./types";
import {WorldClock} from "./WorldClock";

// Writes down what the schedule asks for, each with the world time.
class RecordingStage implements IStage {

    doors: { [mark: string]: IPassage["doors"] } = {}; // on the way there
    sounds: { [phase: number]: ControllablePromise<void> } = {}; // still loading
    scenes: ControllablePromise<void> | null = null; // still running
    onNote: (what: string) => void = () => undefined;

    private readonly log: string[] = [];

    constructor(private readonly clock: WorldClock) {
    }

    // What has happened since the last time.
    take(): string[] {
        return this.log.splice(0);
    }

    walk(villager: string, mark: string): IPassage {
        this.note(`${villager} walks to ${mark}`);
        return {durationMs: 8000, doors: this.doors[mark] ?? []};
    }

    place(villager: string, mark: string) {
        this.note(`${villager} at ${mark}`);
    }

    startScene(scene: ISceneSpec) {
        this.note(`scene ${scene.id}`);
    }

    stopScenes() {
        this.note("scenes stop");
        if (this.scenes)
            this.scenes.resolve();
    }

    scenesOver(): Promise<void> {
        return this.scenes ?? Promise.resolve();
    }

    phaseReady(index: number): Promise<void> {
        return this.sounds[index] ?? Promise.resolve();
    }

    passDoor(villager: string, door: string) {
        this.note(`${villager} passes ${door}`);
    }

    phaseStarted(index: number, day: number) {
        this.note(`bell ${index} of day ${day}`);
    }

    phaseWaiting() {
        this.note("waiting for sounds");
    }

    private note(what: string) {
        this.log.push(`${this.clock.now()} ${what}`);
        this.onNote(what);
    }
}

const timers: ITimers = {
    setTimeout(fn, ms) {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
    }
};

function walk(villager: string, at: number, to: string): IWalkSpec {
    return {villager, at, to};
}

function scene(id: string, at: number): ISceneSpec {
    return {id, at, cast: {}, lines: []};
}

function phase(id: string, walks: IWalkSpec[], scenes: ISceneSpec[]): IPhaseSpec {
    return {id, name: id, durationMs: 90000, walks, scenes};
}

const DAY: IDaySpec = {
    start: {marta: "bar", garrick: "forge"},
    phases: [
        phase("morning", [walk("marta", 10000, "square")], [scene("gossip", 35000)]),
        phase("noon", [walk("garrick", 5000, "tavern")], [scene("quarrel", 35000)]),
        phase("dusk", [walk("marta", 10000, "manor"), walk("garrick", 20000, "garden")], [scene("plot", 30000)]),
        phase("night", [walk("marta", 20000, "bar"), walk("garrick", 8000, "forge")], [scene("regret", 60000)])
    ]
};

function dayOf(walks: IWalkSpec[], scenes: ISceneSpec[]): IDaySpec {
    return {start: {marta: "bar", garrick: "forge"}, phases: [phase("only", walks, scenes)]};
}

let ahead: number; // how much further scene time is than the timers
let clock: WorldClock;
let stage: RecordingStage;
let runner: ScheduleRunner;

function setUp(day: IDaySpec) {
    clock = new WorldClock(() => engine.world.getSceneTime() + ahead);
    stage = new RecordingStage(clock);
    runner = new ScheduleRunner(day, clock, stage, timers);
}

async function begin(phase?: number, day?: number) {
    await runner.start(phase, day);
    stage.take();
}

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

async function settle() {
    await pass(0);
}

function withoutTimes(log: string[]): string[] {
    return log.map(line => line.replace(/^\S+ /, ""));
}

beforeEach(() => {
    vi.useFakeTimers();
    engine.world = new FakeWorld();
    ahead = 0;
    setUp(DAY);
});

afterEach(() => {
    runner.stop();
    vi.restoreAllMocks();
});

describe("where everyone stands when a phase begins", () => {

    test("the day begins at its start marks", () => {
        expect(ScheduleRunner.startMarks(DAY, 0)).toEqual({marta: "bar", garrick: "forge"});
    });

    test("later, it is where their last walk took them, or where they already were", () => {
        expect(ScheduleRunner.startMarks(DAY, 1)).toEqual({marta: "square", garrick: "forge"});
        expect(ScheduleRunner.startMarks(DAY, 3)).toEqual({marta: "manor", garrick: "garden"});
    });

    test("the last walk is the latest one, however they are listed", () => {
        const day = dayOf([walk("marta", 50000, "garden"), walk("marta", 10000, "square")], []);
        expect(ScheduleRunner.startMarks(day, 1)).toEqual({marta: "garden", garrick: "forge"});
    });

    test("asking does not change the day", () => {
        ScheduleRunner.startMarks(DAY, 3);
        expect(DAY.start).toEqual({marta: "bar", garrick: "forge"});
    });
});

describe("starting", () => {

    test("everyone is in place before the bell rings", async () => {
        await runner.start();
        expect(stage.take()).toEqual(["0 marta at bar", "0 garrick at forge", "0 bell 0 of day 1"]);
    });

    test("a saved game starts in a later phase and day", async () => {
        await runner.start(2, 3);
        expect(stage.take()).toEqual(["0 marta at square", "0 garrick at tavern", "0 bell 2 of day 3"]);
        expect(runner.phase).toBe(2);
        expect(runner.day).toBe(3);

        await pass(4000);
        expect(runner.sincePhaseStart).toBe(4000);
    });

    test("the first phase waits for its sounds and takes no world time for it", async () => {
        const sounds = stage.sounds[0] = new ControllablePromise<void>();
        const begun = vi.fn();
        const started = runner.start().then(begun);
        await pass(3000);

        expect(stage.take()).toEqual(["0 marta at bar", "0 garrick at forge", "0 waiting for sounds"]);
        expect(begun).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);

        sounds.resolve();
        await started;
        expect(stage.take()).toEqual(["0 bell 0 of day 1"]);
    });

    test("starting again leaves nothing of the day before", async () => {
        await begin();
        await pass(20000);
        stage.take();

        await runner.start(1, 2);
        expect(stage.take()).toEqual(["20000 marta at square", "20000 garrick at forge", "20000 bell 1 of day 2"]);
        expect(runner.sincePhaseStart).toBe(0);
        expect(vi.getTimerCount()).toBe(1);

        await pass(35000);
        expect(stage.take()).toEqual(["25000 garrick walks to tavern", "55000 scene quarrel"]);
    });
});

describe("a day running by itself", () => {

    const FIVE_MINUTES_FROM_DUSK = [
        "10000 marta walks to manor",
        "20000 garrick walks to garden",
        "30000 scene plot",
        "90000 bell 3 of day 1",
        "98000 garrick walks to forge",
        "110000 marta walks to bar",
        "150000 scene regret",
        "180000 bell 0 of day 2",
        "190000 marta walks to square",
        "215000 scene gossip",
        "270000 bell 1 of day 2",
        "275000 garrick walks to tavern"
    ];

    test("everything happens at its time, with one timer for whatever is next", async () => {
        await begin();
        expect(vi.getTimerCount()).toBe(1);

        await pass(9999);
        expect(stage.take()).toEqual([]);
        await pass(1);
        expect(stage.take()).toEqual(["10000 marta walks to square"]);
        expect(vi.getTimerCount()).toBe(1);

        await pass(25000);
        expect(stage.take()).toEqual(["35000 scene gossip"]);
        expect(vi.getTimerCount()).toBe(1);

        await pass(55000);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1"]);
        expect(runner.phase).toBe(1);
        expect(runner.sincePhaseStart).toBe(0);
        expect(vi.getTimerCount()).toBe(1);
    });

    test("five idle minutes run every event in order, over the end of the day, with one wake-up each", async () => {
        await begin(2, 1);
        const set = vi.spyOn(timers, "setTimeout");
        await pass(300000);

        expect(stage.take()).toEqual(FIVE_MINUTES_FROM_DUSK);
        expect(set).toHaveBeenCalledTimes(FIVE_MINUTES_FROM_DUSK.length);
    });

    test("five minutes that pass at once run the same events in the same order", async () => {
        await begin(2, 1);
        ahead += 290000;
        await pass(10000);

        expect(withoutTimes(stage.take())).toEqual(withoutTimes(FIVE_MINUTES_FROM_DUSK));
        expect(runner.sincePhaseStart).toBe(30000);

        await pass(5000);
        expect(stage.take()).toEqual(["305000 scene quarrel"]);
    });

    test("things due at the same time go in a fixed order: doors, walks, scenes", async () => {
        setUp(dayOf(
            [walk("marta", 20000, "garden"), walk("garrick", 20000, "tavern"), walk("marta", 10000, "square")],
            [scene("gossip", 20000)]
        ));
        stage.doors.square = [{id: "front", atMs: 10000}];
        await begin();
        await pass(20000);

        expect(stage.take()).toEqual([
            "10000 marta walks to square",
            "20000 marta passes front",
            "20000 marta walks to garden",
            "20000 garrick walks to tavern",
            "20000 scene gossip"
        ]);
    });

    test("something due as the phase begins comes after its bell", async () => {
        setUp(dayOf([walk("marta", 0, "square")], [scene("gossip", 0)]));
        await runner.start();
        expect(stage.take().slice(-3)).toEqual(["0 bell 0 of day 1", "0 marta walks to square", "0 scene gossip"]);
    });
});

describe("timers that do not keep time", () => {

    test("a late timer does not delay what comes after it", async () => {
        await begin();
        await pass(9000);
        ahead += 1040;
        await pass(1000);
        expect(stage.take()).toEqual(["11040 marta walks to square"]);

        await pass(23960);
        expect(stage.take()).toEqual(["35000 scene gossip"]);
    });

    test("a late timer at the end of a phase does not make the day longer", async () => {
        await begin();
        await pass(89000);
        stage.take();
        ahead += 1500;
        await pass(1000);
        expect(stage.take()).toEqual(["91500 bell 1 of day 1"]);
        expect(runner.sincePhaseStart).toBe(1500);

        await pass(88500);
        expect(stage.take()).toEqual(["95000 garrick walks to tavern", "125000 scene quarrel", "180000 bell 2 of day 1"]);
    });

    test("an early timer waits for the rest", async () => {
        await begin();
        await pass(5000);
        ahead -= 7;
        await pass(5000);
        expect(stage.take()).toEqual([]);
        expect(vi.getTimerCount()).toBe(1);

        await pass(7);
        expect(stage.take()).toEqual(["10000 marta walks to square"]);
    });

    test("a time between two milliseconds takes one wake-up", async () => {
        stage.doors.square = [{id: "front", atMs: 1500.4}];
        await begin();
        await pass(10000);
        stage.take();

        const set = vi.spyOn(timers, "setTimeout");
        await pass(1501);
        expect(stage.take()).toEqual(["11501 marta passes front"]);
        expect(set).toHaveBeenCalledTimes(1);
    });
});

describe("while the clock is held or moved", () => {

    test("a menu stops the schedule, and it goes on from the same point", async () => {
        await begin();
        await pass(12000);
        stage.take();

        const release = clock.hold();
        expect(vi.getTimerCount()).toBe(0);
        await pass(40000);
        expect(stage.take()).toEqual([]);

        release();
        expect(vi.getTimerCount()).toBe(1);
        await pass(22999);
        expect(stage.take()).toEqual([]);
        await pass(1);
        expect(stage.take()).toEqual(["35000 scene gossip"]);
    });

    test("a menu opened by one event keeps back the others that are due", async () => {
        setUp(dayOf([walk("marta", 10000, "square")], [scene("gossip", 10000)]));
        await begin();
        let release: DeregisterFunction = () => undefined;
        stage.onNote = what => {
            if (what === "marta walks to square")
                release = clock.hold();
        };

        await pass(15000);
        expect(stage.take()).toEqual(["10000 marta walks to square"]);
        expect(vi.getTimerCount()).toBe(0);

        release();
        expect(stage.take()).toEqual(["10000 scene gossip"]);
    });

    test("a skip within a phase runs what it passes over, in order", async () => {
        await begin();
        clock.skipTo(50000);
        expect(stage.take()).toEqual(["50000 marta walks to square", "50000 scene gossip"]);

        await pass(40000);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1"]);
    });
});

describe("doors on the way", () => {

    test("each is passed at its time, and the day goes on as planned", async () => {
        stage.doors.square = [{id: "front", atMs: 1500}, {id: "gate", atMs: 6000}];
        await begin();
        await pass(35000);

        expect(stage.take()).toEqual([
            "10000 marta walks to square",
            "11500 marta passes front",
            "16000 marta passes gate",
            "35000 scene gossip"
        ]);
    });

    test("a villager held by a menu passes them later by as much", async () => {
        stage.doors.square = [{id: "front", atMs: 1500}];
        await begin();
        await pass(11000);
        stage.take();

        const release = clock.hold();
        await pass(40000);
        release();
        expect(stage.take()).toEqual([]);

        await pass(500);
        expect(stage.take()).toEqual(["11500 marta passes front"]);
    });

    test("a new walk drops the doors left on that villager's old way, and nobody else's", async () => {
        setUp(dayOf([walk("marta", 10000, "square"), walk("garrick", 12000, "tavern"), walk("marta", 14000, "bar")], []));
        stage.doors = {
            square: [{id: "front", atMs: 1500}, {id: "gate", atMs: 6000}],
            tavern: [{id: "cellar", atMs: 5000}],
            bar: [{id: "front", atMs: 2500}]
        };
        await begin();
        await pass(30000);

        expect(stage.take()).toEqual([
            "10000 marta walks to square",
            "11500 marta passes front",
            "12000 garrick walks to tavern",
            "14000 marta walks to bar",
            "16500 marta passes front",
            "17000 garrick passes cellar"
        ]);
    });
});

describe("the end of a phase", () => {

    test("a scene that takes longer than planned is heard to its end, and the next phase begins later by as much", async () => {
        const scenes = stage.scenes = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        stage.take();
        expect(vi.getTimerCount()).toBe(0);

        await pass(4000);
        expect(stage.take()).toEqual([]);
        expect(clock.held).toBe(false);

        scenes.resolve();
        await settle();
        expect(stage.take()).toEqual(["94000 bell 1 of day 1"]);
        expect(runner.sincePhaseStart).toBe(0);

        await pass(5000);
        expect(stage.take()).toEqual(["99000 garrick walks to tavern"]);
    });

    test("a next phase that is still downloading holds world time until its sounds are there", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        expect(stage.take().pop()).toBe("90000 waiting for sounds");
        expect(vi.getTimerCount()).toBe(0);

        await pass(20000);
        expect(stage.take()).toEqual([]);
        expect(clock.now()).toBe(90000);

        sounds.resolve();
        await settle();
        expect(stage.take()).toEqual(["90000 bell 1 of day 1"]);
        expect(clock.held).toBe(false);

        await pass(5000);
        expect(stage.take()).toEqual(["95000 garrick walks to tavern"]);
    });

    test("nobody is told to wait for sounds while a scene is still running", async () => {
        const scenes = stage.scenes = new ControllablePromise<void>();
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(91000);
        expect(stage.take()).not.toContain("90000 waiting for sounds");

        scenes.resolve();
        await settle();
        expect(stage.take()).toEqual(["91000 waiting for sounds"]);

        sounds.resolve();
        await settle();
        expect(stage.take()).toEqual(["91000 bell 1 of day 1"]);
    });

    test("sounds that are there do not count as waiting, even if the answer goes through a few promises", async () => {
        const load = async () => {
            await Promise.resolve();
        };
        vi.spyOn(stage, "phaseReady").mockImplementation(async () => {
            await load();
        });
        await begin();
        await pass(90000);
        expect(stage.take()).toEqual(["10000 marta walks to square", "35000 scene gossip", "90000 bell 1 of day 1"]);
    });

    test("a menu opened while the sounds are loading puts off the bell until it closes", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        stage.take();

        const release = clock.hold();
        sounds.resolve();
        await pass(10000);
        expect(stage.take()).toEqual([]);
        expect(clock.now()).toBe(90000);

        release();
        await pass(5000);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1", "95000 garrick walks to tavern"]);
    });
});

describe("waiting for the bell", () => {

    test("the rest of the phase is skipped and the next one begins", async () => {
        await begin();
        await pass(20000);
        stage.take();

        await runner.waitForBell();
        expect(stage.take()).toEqual([
            "20000 scenes stop", "20000 marta at square", "20000 garrick at forge", "90000 bell 1 of day 1"
        ]);
        expect(runner.phase).toBe(1);
        expect(runner.sincePhaseStart).toBe(0);
        expect(vi.getTimerCount()).toBe(1);

        await pass(90000);
        expect(stage.take()).toEqual(["95000 garrick walks to tavern", "125000 scene quarrel", "180000 bell 2 of day 1"]);
    });

    test("a walk that is cut short passes no more doors", async () => {
        stage.doors.square = [{id: "front", atMs: 4000}];
        await begin();
        await pass(12000);
        await runner.waitForBell();
        stage.take();

        await pass(10000);
        expect(stage.take()).toEqual(["95000 garrick walks to tavern"]);
    });

    test("the last bell of the day opens the next one", async () => {
        await begin(3, 1);
        await runner.waitForBell();
        expect(stage.take()).toEqual([
            "0 scenes stop", "0 marta at bar", "0 garrick at forge", "90000 bell 0 of day 2"
        ]);
        expect(runner.phase).toBe(0);
        expect(runner.day).toBe(2);
    });

    test("the bell waits for the sounds, and asking again joins the first time", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(20000);
        stage.take();

        const first = runner.waitForBell();
        await pass(3000);
        const second = runner.waitForBell();
        await pass(3000);
        expect(stage.take()).toEqual([
            "20000 scenes stop", "20000 marta at square", "20000 garrick at forge", "90000 waiting for sounds"
        ]);
        expect(clock.now()).toBe(90000);

        sounds.resolve();
        await Promise.all([first, second]);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1"]);
        expect(clock.held).toBe(false);
    });

    test("a phase that has ended and waits for its sounds is joined, and nobody is moved", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        stage.take();

        const bell = runner.waitForBell();
        await settle();
        expect(stage.take()).toEqual([]);

        sounds.resolve();
        await bell;
        expect(stage.take()).toEqual(["90000 bell 1 of day 1"]);
    });

    test("a scene that runs on after its phase is cut off, and the bell rings once", async () => {
        stage.scenes = new ControllablePromise<void>();
        await begin();
        await pass(93000);
        stage.take();

        await runner.waitForBell();
        await pass(5000);
        expect(stage.take()).toEqual([
            "93000 scenes stop",
            "93000 marta at square",
            "93000 garrick at forge",
            "93000 bell 1 of day 1",
            "98000 garrick walks to tavern"
        ]);
    });

    test("asked for in a menu, the bell rings when the last one has closed", async () => {
        await begin();
        await pass(20000);
        stage.take();
        const closeMenu = clock.hold();
        const closeJournal = clock.hold();
        await pass(1000);

        const bell = runner.waitForBell();
        await settle();
        expect(stage.take()).toEqual(["20000 scenes stop", "20000 marta at square", "20000 garrick at forge"]);
        closeJournal();
        await pass(60000);
        expect(stage.take()).toEqual([]);
        expect(clock.now()).toBe(90000);
        expect(vi.getTimerCount()).toBe(0);

        closeMenu();
        await bell;
        await pass(5000);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1", "95000 garrick walks to tavern"]);
    });

    test("a menu that closes before the sounds are there does not start the clock", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(20000);
        const release = clock.hold();
        const bell = runner.waitForBell();
        await settle();

        release();
        await pass(3000);
        expect(clock.now()).toBe(90000);
        stage.take();

        sounds.resolve();
        await bell;
        await pass(5000);
        expect(stage.take()).toEqual(["90000 bell 1 of day 1", "95000 garrick walks to tavern"]);
    });
});

describe("stopping", () => {

    test("no timer is left, and nothing happens afterwards", async () => {
        await begin();
        await pass(12000);
        stage.take();

        runner.stop();
        clock.hold()();
        clock.skipTo(50000);
        expect(vi.getTimerCount()).toBe(0);
        await pass(400000);
        expect(stage.take()).toEqual([]);
    });

    test("an event that stops the schedule is the last one", async () => {
        setUp(dayOf([], [scene("gossip", 10000), scene("quarrel", 10000)]));
        await begin();
        stage.onNote = () => runner.stop();

        await pass(10000);
        expect(stage.take()).toEqual(["10000 scene gossip"]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("nothing starts when the last scene ends after that", async () => {
        const scenes = stage.scenes = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        stage.take();

        runner.stop();
        scenes.resolve();
        await settle();
        expect(stage.take()).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("nothing starts when the sounds arrive after that, and the clock is let go", async () => {
        const sounds = stage.sounds[1] = new ControllablePromise<void>();
        await begin();
        await pass(90000);
        stage.take();

        runner.stop();
        expect(clock.held).toBe(false);
        sounds.resolve();
        await settle();
        expect(stage.take()).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("nothing starts when a menu closes after that", async () => {
        const release = clock.hold();
        void runner.start();
        await settle();
        stage.take();

        runner.stop();
        release();
        await pass(100000);
        expect(stage.take()).toEqual([]);
    });

    test("stopping right after starting never holds the clock", async () => {
        stage.sounds[0] = new ControllablePromise<void>();
        const started = runner.start();
        runner.stop();
        await started;

        expect(stage.take()).toEqual(["0 marta at bar", "0 garrick at forge"]);
        expect(clock.held).toBe(false);
    });
});
