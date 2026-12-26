import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const none = () => undefined;
    const voxmate: any = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none,
            rejectGesture: none
        },
        audio: {sound: none, haptic: none},
        task: {hold: () => none, isolate: (fn: (scopeId: number) => Promise<void>) => fn(7)},
        utility: {splitIntoSentences: (text: string) => [text]}
    };
    (globalThis as any).voxmate = voxmate;
    // Every activity has given its hints already.
    (globalThis as any).localStorage = {getItem: () => "3", setItem: none};
    return voxmate;
});

import {Gesture, ICompassReading, Plane, PlaneEvent, UserInput, UserInputSource} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, Orchestrator} from "../orc";
import {Rolodex} from "../rolodex";
import {flushMicrotasks} from "../testHelpers";
import {CompassWalkUx} from "./CompassWalkUx";
import {ExploratoryPlaneUx} from "./ExploratoryPlaneUx";
import {FakeWorld} from "./fakeWorld";
import {SpatialWorld} from "./SpatialWorld";
import {IWaitingTexts, SpatialWorldActivity} from "./SpatialWorldActivity";
import {SwipeTurnUx} from "./SwipeTurnUx";
import {IDaySpec, IInteractable, ILineSpec, ISoundSpec, IWorldMapSpec, SpatialEvent} from "./types";

const MAP: IWorldMapSpec = {
    name: "Village", bounds: [-20, -20, 20, 20], floor: "grass",
    walls: [],
    doors: [{id: "tavern_door", name: "Tavern door", line: [5, -1, 5, 1], material: "wood", open: false}],
    rooms: [], areas: [],
    landmarks: [{id: "fountain", name: "Fountain", x: -8, y: 0, sound: "core/water.ogg"}],
    marks: [{id: "forge", x: 0, y: 1.5}, {id: "well", x: 0, y: 6}]
};

const SOUNDS: ISoundSpec = {
    footsteps: {grass: "core/grass.ogg"},
    doorOpen: "core/open.ogg", doorClose: "core/close.ogg", bump: "core/bump.ogg", bell: "core/bell.ogg"
};

function line(id: string): ILineSpec {
    return {id, speaker: "smith", text: id, recording: `voices/${id}.ogg`};
}

const DAY: IDaySpec = {
    start: {smith: "forge"},
    phases: [
        {
            id: "morning", name: "Morning", durationMs: 60_000,
            walks: [{villager: "smith", at: 10_000, to: "well"}],
            scenes: [{id: "gossip", at: 30_000, cast: {smith: "well"}, lines: [line("gossip")]}]
        },
        {
            id: "noon", name: "Noon", durationMs: 60_000,
            walks: [],
            scenes: [{id: "quarrel", at: 30_000, cast: {smith: "well"}, lines: [line("quarrel")]}]
        }
    ]
};

const OFFLINE = "The story has to wait, because there is no internet connection. Do you want to try again?";

// What this test does with the game. Each test starts with a game that does nothing special.
interface IPlot {
    introduction: () => Promise<unknown>;
    meeting: () => Promise<unknown>;
    entries: (menu: Rolodex) => void;
}

let plot: IPlot;
let controls: string;
let village: Village;

const onTheirWay = new Map<string, ControllablePromise<void>>();
const troubles = new Map<string, string>();

engine.assets = {
    prefetch: async () => undefined,
    ensure: async (name: string) => {
        await onTheirWay.get(name);
        if (troubles.has(name))
            throw troubles.get(name);
    }
};

class Village extends SpatialWorldActivity {

    readonly events: SpatialEvent[] = [];
    readonly met: string[] = [];
    readonly asked: string[] = [];
    farewells = 0;

    constructor() {
        super(
            timers => new SpatialWorld({
                map: MAP, villagers: [{id: "smith", name: "Smith", voice: "cast:man_gruff"}], day: DAY, sounds: SOUNDS,
                durations: () => 1000, prefetch: () => [], player: {x: 0, y: 0}, timers
            }),
            timers => [new SwipeTurnUx(), new CompassWalkUx(timers), new ExploratoryPlaneUx(timers)],
            controls);
        village = this;
    }

    override aside<Q>(fn: () => Promise<Q>, options?: { ducked?: boolean }): Promise<Q> {
        return super.aside(fn, options);
    }

    talk(): Promise<unknown> {
        const topics = this.roll().setTitle("You talk to Smith");
        for (const topic of ["The well", "The bread"])
            topics.add(topic, async () => void this.asked.push(topic));
        return this.aside(() => topics.run());
    }

    protected override async begin() {
        await Promise.all([super.begin(), plot.introduction()]);
    }

    protected override async onInteract(target: IInteractable) {
        if (target.kind !== "villager")
            return super.onInteract(target);
        this.met.push(target.name);
        await plot.meeting();
    }

    protected override onWorldEvent(event: SpatialEvent) {
        this.events.push(event);
    }

    protected override addMenuEntries(menu: Rolodex) {
        plot.entries(menu);
    }

    protected override async openJournal() {
        await this.roll("Page one", "Page two").run();
    }

    protected override async openSettings() {
        const settings = this.roll();
        for (const {id, name} of this.drivers)
            settings.add(name, async () => {
                this.useDriver(id);
                settings.unwind();
            });
        await settings.run();
    }

    protected override worldHelp() {
        return ["Find out who did it."];
    }

    protected override async onLeave() {
        ++this.farewells;
    }
}

class Stroll extends Village {

    protected override get waitingTexts(): IWaitingTexts {
        return {
            loading: "The birds are on their way.",
            retry: "Call the birds again",
            failures: {offline: "The birds cannot come.", unavailable: "The birds are asleep."}
        };
    }
}

Object.defineProperty(Stroll.prototype, "openJournal", {value: undefined});

// esbuild keeps ORC's context across an await in a voxlet, and vitest does not.
class TestOrchestrator extends Orchestrator {
    override getContext(): any {
        return super.getContext() ?? {activity: this.getTopActivity()};
    }
}

class Phone {

    readonly spoken: string[] = [];
    deliver: (ui: UserInput) => void = () => undefined;

    private speech: ControllablePromise<any> | null = null;
    private sequence = 0;

    // What it is saying at the moment.
    get saying(): string | null {
        return this.speech && this.spoken[this.spoken.length - 1];
    }

    say(text: string) {
        this.finishSpeech({interrupted: true, interruptionInput: null});
        this.spoken.push(text);
        const speech = new ControllablePromise<any>();
        this.speech = speech;
        return Object.assign(speech, {
            cancel: () => {
                if (this.speech === speech)
                    this.speech = null;
                speech.reject("cancelled");
            }
        });
    }

    async hearOut() {
        this.finishSpeech({interrupted: false, interruptionInput: null});
        await settle();
    }

    // Everything that is said without being asked, one after the other.
    async hearAll(): Promise<string[]> {
        while (this.speech)
            await this.hearOut();
        return this.spoken;
    }

    // A gesture during speech comes back from say(), and then once more marked as an interrupt.
    async swipe(gesture: Gesture) {
        const isInterrupt = this.speech !== null;
        const ui: UserInput = {
            kind: "gesture", gesture, source: UserInputSource.Screen, sequence: ++this.sequence, isInterrupt: false,
            origin: Date.now()
        };
        this.finishSpeech({interrupted: true, interruptionInput: ui});
        this.deliver({...ui, isInterrupt});
        await settle();
    }

    // Goes through a menu until it reads this entry, and picks it.
    async choose(entry: string) {
        for (let steps = 0; this.saying !== entry; ++steps) {
            if (steps > 12)
                throw new Error(`'${entry}' is not in the menu`);
            await this.hearOut();
            if (!this.speech)
                await this.swipe(Gesture.Down);
        }
        await this.hearOut();
        await this.swipe(Gesture.Right);
    }

    private finishSpeech(result: { interrupted: boolean, interruptionInput: UserInput | null }) {
        const {speech} = this;
        this.speech = null;
        speech?.resolve(result);
    }
}

class Screen {

    plane: Plane | null = null;
    private tell: (event: PlaneEvent) => void = () => undefined;

    showPlane(plane: Plane, onEvent: (event: PlaneEvent) => void): string {
        this.plane = plane;
        this.tell = onEvent;
        return "plane";
    }

    clearPlane(): boolean {
        this.plane = null;
        return true;
    }

    async doubleTap(regionId: string) {
        this.tell({type: "activate", layerId: "plane", regionId, mode: "doubleTap", x: 0, y: 0});
        await settle();
    }

    async swipeDownWithTwoFingers() {
        this.tell({type: "twoFingerSwipe", layerId: "plane", gesture: "DoubleDown"});
        await settle();
    }
}

class Compass {

    readonly watchers = new Set<(reading: ICompassReading) => void>();

    watch(handler: (reading: ICompassReading) => void) {
        this.watchers.add(handler);
        return () => void this.watchers.delete(handler);
    }

    point(azimuth: number) {
        for (const watcher of [...this.watchers])
            watcher({azimuth, accuracy: 3});
    }
}

let orchestrator: Orchestrator;
let running: Promise<unknown>; // resolves with the error the game ended with, if there is one
let crash: unknown;            // the one this test expects
let phone: Phone;
let screen: Screen;
let compass: Compass;

async function settle() {
    await flushMicrotasks(1000);
}

async function play(driver: string = "swipe", game: new () => Village = Village) {
    controls = driver;
    orchestrator = new TestOrchestrator();
    running = orchestrator.start(game).then(() => undefined, error => error);
    await settle();
}

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
}

async function openMenu() {
    await phone.swipe(Gesture.DoubleDown);
}

// Everyone, and the clock with them.
function isPaused(): boolean {
    return village.world.clock.held && engine.world.getObjects().every(({paused}: { paused: boolean }) => paused);
}

function expectPlayGoesOn() {
    expect(village.world.clock.held).toBe(false);
    expect(engine.world.getObjects().some(({paused}: { paused: boolean }) => paused)).toBe(false);
    expect(engine.world.ducking).toBe(1);
    expect(orchestrator.isNavigationSuspended).toBe(true);
}

beforeEach(() => {
    vi.useFakeTimers();
    onTheirWay.clear();
    troubles.clear();
    crash = undefined;
    plot = {introduction: async () => undefined, meeting: () => village.talk(), entries: () => undefined};

    phone = new Phone();
    screen = new Screen();
    compass = new Compass();
    engine.world = new FakeWorld();
    engine.ui = screen;
    engine.compass = compass;
    engine.audio.say = (text: string) => phone.say(text);
    engine.input.subscribe = (deliver: (ui: UserInput) => void) => {
        phone.deliver = deliver;
        return () => undefined;
    };
    engine.task.ground = async () => undefined;
    engine.task.delay = () => {
        const never = new ControllablePromise<void>();
        return Object.assign(never, {cancel: () => never.reject("cancelled")});
    };
});

afterEach(async () => {
    village.end();
    expect(await running).toBe(crash);
    await settle(); // whatever was open closes before the next game begins
});

describe("the controls that all drivers share", () => {

    test("a swipe to the left turns instead of leaving", async () => {
        await play();

        await phone.swipe(Gesture.Left);

        expect(village.world.player().facing).toBe(315);
        expect(phone.saying).toBe("north-west");
        expect(village.isActive).toBe(true);
    });

    test("a swipe to the right turns and does not interact with the villager beside the player", async () => {
        await play();

        await phone.swipe(Gesture.Right);

        expect(village.world.player().facing).toBe(45);
        expect(village.met).toEqual([]);
    });

    test("two fingers up say where the player is, while the world goes on", async () => {
        await play();

        await phone.swipe(Gesture.DoubleUp);

        expect(phone.saying).toBe(village.world.controller.describePosition());
        expectPlayGoesOn();
    });

    test("a gesture that cuts off what is said still counts, and only once", async () => {
        await play();
        await phone.swipe(Gesture.DoubleUp);

        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(315);

        await phone.swipe(Gesture.DoubleDown);
        expect(phone.saying).toBe("Menu");
    });

    test("a double-tap begins a conversation, in which swipes move through what can be said", async () => {
        await play();

        await phone.swipe(Gesture.DoubleTap);
        expect(phone.saying).toBe("You talk to Smith");
        expect(isPaused()).toBe(true);
        expect(engine.world.ducking).toBe(1);

        await phone.choose("The bread");
        expect(village.asked).toEqual(["The bread"]);

        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(0);
        expectPlayGoesOn();
    });

    test("a second double-tap does not begin the same conversation twice", async () => {
        const thinking = new ControllablePromise<void>();
        plot.meeting = () => thinking;
        await play();

        await phone.swipe(Gesture.DoubleTap);
        await phone.swipe(Gesture.DoubleTap);
        expect(village.met).toEqual(["Smith"]);

        thinking.resolve();
        await settle();
        await phone.swipe(Gesture.DoubleTap);
        expect(village.met).toEqual(["Smith", "Smith"]);
    });

    test("a double-tap opens and closes a door, and the game hears of it", async () => {
        await play();
        engine.world.put("player", 4, 0);

        await phone.swipe(Gesture.DoubleTap);
        expect(village.world.map.isDoorOpen("tavern_door")).toBe(true);
        expect(village.events).toContainEqual({type: "door_changed", door: "tavern_door", open: true});

        await phone.swipe(Gesture.DoubleTap);
        expect(village.world.map.isDoorOpen("tavern_door")).toBe(false);
    });

    test("an error in what a gesture sets off ends the game instead of getting lost", async () => {
        crash = new Error("broken");
        plot.meeting = () => Promise.reject(crash);
        await play();

        await phone.swipe(Gesture.DoubleTap);

        expect(await running).toBe(crash);
    });
});

describe("the menu", () => {

    test("it stops everybody and lowers the scene until it closes", async () => {
        await play();

        await openMenu();
        expect(phone.saying).toBe("Menu");
        expect(isPaused()).toBe(true);
        expect(engine.world.ducking).toBe(0.25);

        await phone.hearOut();
        expect(phone.saying).toBe("Journal");

        await phone.swipe(Gesture.Left);
        expect(phone.saying).toBe(null);
        expectPlayGoesOn();

        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(315);
    });

    test("the day goes on where the menu stopped it", async () => {
        await play();
        await pass(5000);

        await openMenu();
        await pass(40_000);
        await phone.swipe(Gesture.Left);

        await pass(4900);
        expect(village.world.villager("smith").moving).toBe(false);
        await pass(200);
        expect(village.world.villager("smith").moving).toBe(true);
    });

    test("the game's own entries come between the journal and the settings", async () => {
        plot.entries = menu => void menu.add("Change form");
        await play();
        await openMenu();
        await phone.hearOut();

        const entries: (string | null)[] = [];
        while (!entries.includes(phone.saying)) {
            entries.push(phone.saying);
            await phone.hearOut();
            await phone.swipe(Gesture.Down);
        }

        expect(entries).toEqual(["Journal", "Wait for the next bell", "Change form", "Settings", "Help", "Leave"]);
    });

    test("a game without a journal has no entry for one", async () => {
        await play("swipe", Stroll);
        await openMenu();
        await phone.hearOut();

        expect(phone.saying).toBe("Wait for the next bell");
    });

    test("an entry can do something once it has closed", async () => {
        let ducking = NaN;
        plot.entries = menu => void menu.add("Whistle", async () => () => void (ducking = engine.world.ducking));
        await play();
        await openMenu();

        await phone.choose("Whistle");

        expect(ducking).toBe(1);
        expectPlayGoesOn();
    });

    test("the journal opens from it and closes back into it", async () => {
        await play();
        await openMenu();

        await phone.choose("Journal");
        expect(phone.saying).toBe("Page one");
        await phone.hearOut();
        await phone.swipe(Gesture.Down);
        expect(phone.saying).toBe("Page two");

        await phone.swipe(Gesture.Left);
        expect(phone.saying).toBe("Journal");
        expect(isPaused()).toBe(true);
    });

    test("waiting for the next bell closes it and begins the next phase", async () => {
        await play();
        await openMenu();

        await phone.choose("Wait for the next bell");

        expect(village.world.schedule.phase).toBe(1);
        expect(village.events).toContainEqual({type: "phase_started", phase: "noon", index: 1, day: 1});
        expectPlayGoesOn();
    });

    test("leaving lets the game say goodbye, then clears the scene and gives it back its volume", async () => {
        await play();
        await openMenu();

        await phone.choose("Leave");

        expect(await running).toBeUndefined();
        expect(village.farewells).toBe(1);
        expect(engine.world.getObjects()).toEqual([]);
        expect(engine.world.ducking).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("an entry that throws ends the game, with the scene at its volume again", async () => {
        crash = new Error("broken");
        plot.entries = menu => void menu.add("Change form", () => Promise.reject(crash));
        await play();
        await openMenu();

        await phone.choose("Change form");

        expect(await running).toBe(crash);
        expect(engine.world.ducking).toBe(1);
    });

    test("it can be left before the first sounds have loaded, when nothing else works yet", async () => {
        onTheirWay.set("core/water.ogg", new ControllablePromise<void>());
        await play();

        await phone.swipe(Gesture.Left);
        await phone.swipe(Gesture.DoubleUp);
        expect(village.world.player().facing).toBe(0);
        expect(phone.spoken).toEqual([]);

        await openMenu();
        await phone.choose("Leave");
        expect(await running).toBeUndefined();
    });
});

describe("whatever is opened over the world", () => {

    test("an activity that throws inside leaves the world as it was, if the game catches the error", async () => {
        const caught: unknown[] = [];
        const error = new Error("broken");
        plot.meeting = () => village.aside(() => village.exec(new class extends Activity {
            protected override async run() {
                throw error;
            }
        }), {ducked: true}).catch(e => caught.push(e));
        await play();

        await phone.swipe(Gesture.DoubleTap);

        expect(caught).toEqual([error]);
        expectPlayGoesOn();
        await phone.swipe(Gesture.Right);
        expect(village.world.player().facing).toBe(45);
    });

    test("an activity that the player leaves with a swipe leaves the world as it was", async () => {
        plot.meeting = () => village.aside(() => village.exec(new class extends Activity {
            protected override async run() {
                await this.sayContent("A long story");
                await this.get();
            }
        }), {ducked: true});
        await play();
        await phone.swipe(Gesture.DoubleTap);
        expect(phone.saying).toBe("A long story");
        await phone.hearOut();

        await phone.swipe(Gesture.Left);

        expectPlayGoesOn();
        await phone.swipe(Gesture.Right);
        expect(village.world.player().facing).toBe(45);
    });

    test("the world waits until the outermost has closed", async () => {
        await play("touch");
        const inner = new ControllablePromise<void>();
        const outer = new ControllablePromise<void>();
        const over = village.aside(async () => {
            await village.aside(() => inner, {ducked: true});
            await outer;
        }, {ducked: true});

        inner.resolve();
        await settle();
        expect(isPaused()).toBe(true);
        expect(engine.world.ducking).toBe(0.25);
        expect(screen.plane).toBe(null);

        outer.resolve();
        await over;
        expectPlayGoesOn();
        expect(screen.plane).not.toBe(null);
    });

    test("an introduction covers the loading, and the day begins when it is over", async () => {
        plot.introduction = () => village.aside(() => village.sayContent("Once upon a time"));
        await play("touch");
        await pass(20_000);
        expect(phone.spoken).toEqual(["Once upon a time"]);
        expect(village.events).not.toContainEqual(expect.objectContaining({type: "phase_started"}));
        expect(isPaused()).toBe(true);
        expect(screen.plane).toBe(null);

        await phone.hearOut();
        expectPlayGoesOn();
        expect(screen.plane).not.toBe(null);
        await pass(9900);
        expect(village.world.villager("smith").moving).toBe(false);
        await pass(200);
        expect(village.world.villager("smith").moving).toBe(true);
    });
});

describe("help", () => {

    test("it stops the world and explains the game, then how to move, then what is always the same", async () => {
        await play();

        await phone.swipe(Gesture.CircleClockwise);
        expect(isPaused()).toBe(true);
        expect(engine.world.ducking).toBe(0.25);

        expect(await phone.hearAll()).toEqual([
            "Help", "Find out who did it.", ...village.driver.help,
            expect.stringContaining("two fingers to hear where you are"),
            expect.stringContaining("two fingers to open the menu")
        ]);
        await phone.swipe(Gesture.Left);
        expectPlayGoesOn();
    });

    test("the menu's entry reads the same", async () => {
        await play();
        await phone.swipe(Gesture.CircleClockwise);
        const fromGesture = [...await phone.hearAll()];
        await phone.swipe(Gesture.Left);

        await openMenu();
        await phone.choose("Help");
        phone.spoken.splice(0, phone.spoken.lastIndexOf("Help"));

        expect(await phone.hearAll()).toEqual(fromGesture);
    });

    test("the driver comes back only when ORC has closed the scope help ran in, which takes its watches along", async () => {
        await play("compass");
        const watchersAtTheEnd: number[] = [];
        engine.task.ground = async () => void watchersAtTheEnd.push(compass.watchers.size);

        await phone.swipe(Gesture.CircleClockwise);
        await phone.swipe(Gesture.Left);

        expect(watchersAtTheEnd).toEqual([0]);
        expect(compass.watchers.size).toBe(1);
    });
});

describe("the touch map", () => {

    test("a conversation closes it, gets the swipes, and gives it back", async () => {
        await play("touch");
        expect(screen.plane).not.toBe(null);

        await screen.doubleTap("smith");
        expect(screen.plane).toBe(null);
        expect(phone.saying).toBe("You talk to Smith");

        await phone.choose("The bread");
        expect(village.asked).toEqual(["The bread"]);

        await phone.swipe(Gesture.Left);
        expect(screen.plane).not.toBe(null);
        expectPlayGoesOn();
    });

    test("two fingers down close it and open the menu", async () => {
        await play("touch");

        await screen.swipeDownWithTwoFingers();
        expect(screen.plane).toBe(null);
        expect(phone.saying).toBe("Menu");

        await phone.choose("Journal");
        expect(phone.saying).toBe("Page one");

        await phone.swipe(Gesture.Left);
        await phone.swipe(Gesture.Left);
        expect(screen.plane).not.toBe(null);
    });

    test("it closes when the game ends", async () => {
        await play("touch");

        village.end();
        await running;

        expect(screen.plane).toBe(null);
    });
});

describe("switching drivers", () => {

    test("the one chosen in settings takes over when the menu closes, and nothing else changes", async () => {
        await play();
        await phone.swipe(Gesture.Right);
        await pass(5000);
        await openMenu();
        const [player, now] = [village.world.player(), village.world.clock.now()];

        await phone.choose("Settings");
        await phone.choose("Touch map");
        expect(village.driver.id).toBe("touch");
        expect(screen.plane).toBe(null);
        expect(phone.saying).toBe("Settings");

        await phone.swipe(Gesture.Left);
        expect(screen.plane).not.toBe(null);
        expect(village.world.player()).toEqual(player);
        expect(village.world.clock.now()).toBe(now);
        expect(engine.world.isPlaying("landmark:fountain")).toBe(true);
    });

    test("the compass takes over without turning the player", async () => {
        await play();
        await phone.swipe(Gesture.Right);
        await phone.swipe(Gesture.Right);
        await openMenu();
        await phone.choose("Settings");
        await phone.choose("Turn with your phone");
        await phone.swipe(Gesture.Left);

        compass.point(200);
        expect(village.world.player().facing).toBe(90);

        compass.point(245);
        expect(village.world.player().facing).toBe(135);
    });

    test("it works at once when nothing is open", async () => {
        await play("touch");

        village.useDriver("swipe");
        expect(screen.plane).toBe(null);

        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(315);
    });

    test("an unknown driver is reported by name", async () => {
        await play();

        expect(() => village.useDriver("jetpack")).toThrow("'jetpack'");
    });
});

describe("a story that has to wait for its sounds", () => {

    beforeEach(() => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test("a short wait passes without a word", async () => {
        await play();
        await pass(3000);

        expect(phone.spoken).toEqual([]);
    });

    test("the player hears of a longer one, and can move meanwhile", async () => {
        const arrival = new ControllablePromise<void>();
        onTheirWay.set("voices/gossip.ogg", arrival);
        await play();
        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(315);
        await phone.hearOut();

        await pass(1000);
        expect(phone.saying).toBe("The story is loading.");

        arrival.resolve();
        await settle();
        expect(village.events).toContainEqual({type: "phase_started", phase: "morning", index: 0, day: 1});
        expectPlayGoesOn();
    });

    test("a game without a story says in its own words what it waits for", async () => {
        onTheirWay.set("core/water.ogg", new ControllablePromise<void>());
        await play("swipe", Stroll);
        await pass(1000);
        expect(phone.saying).toBe("The birds are on their way.");
    });

    test("and what it could not load", async () => {
        troubles.set("core/water.ogg", "offline");
        await play("swipe", Stroll);
        expect(phone.saying).toBe("The birds cannot come. Do you want to try again?");
    });

    test("a wait that goes on after a menu or for the first sounds is told of too", async () => {
        const arrival = new ControllablePromise<void>();
        onTheirWay.set("core/water.ogg", arrival);
        await play();
        await openMenu();
        await pass(5000);
        expect(phone.spoken).toEqual(["Menu"]);

        await phone.swipe(Gesture.Left);
        await pass(1000);
        expect(phone.saying).toBe("The story is loading.");

        await phone.hearOut();
        arrival.resolve();
        await settle();
        await openMenu();
        await phone.swipe(Gesture.Left);
        await pass(5000);
        expect(phone.saying).toBe(null);
    });

    test("without a connection the player is told so, and can try again", async () => {
        troubles.set("voices/quarrel.ogg", "offline");
        await play();
        await openMenu();
        await phone.choose("Wait for the next bell");
        expect(phone.saying).toBe(OFFLINE);
        expect(village.world.schedule.phase).toBe(0);

        troubles.clear();
        await phone.choose("Yes");

        expect(village.world.schedule.phase).toBe(1);
        expectPlayGoesOn();
    });

    test("sounds that cannot be loaded for another reason are not blamed on the connection", async () => {
        troubles.set("voices/quarrel.ogg", "unavailable");
        await play();
        await openMenu();

        await phone.choose("Wait for the next bell");

        expect(phone.saying).toContain("its sounds could not be loaded");
    });

    test("after a no the village can still be walked and heard, and the menu offers it first", async () => {
        troubles.set("voices/quarrel.ogg", "offline");
        await play();
        await openMenu();
        await phone.choose("Wait for the next bell");

        await phone.choose("No");
        expect(phone.saying).toBe("You can try again from the menu.");
        expect(engine.world.isPlaying("landmark:fountain")).toBe(true);
        expect(engine.world.ducking).toBe(1);
        await phone.swipe(Gesture.Left);
        expect(village.world.player().facing).toBe(315);

        await openMenu();
        await phone.hearOut();
        expect(phone.saying).toBe("Try loading the story again");

        troubles.clear();
        await phone.choose("Try loading the story again");
        expect(village.world.schedule.phase).toBe(1);
        expectPlayGoesOn();
    });

    test("trouble that comes while a menu is open waits for it to close", async () => {
        const arrival = new ControllablePromise<void>();
        onTheirWay.set("voices/gossip.ogg", arrival);
        troubles.set("voices/gossip.ogg", "offline");
        await play();
        await openMenu();

        arrival.resolve();
        await settle();
        expect(phone.spoken).toEqual(["Menu"]);

        await phone.swipe(Gesture.Left);
        expect(phone.saying).toBe(OFFLINE);
    });
});
