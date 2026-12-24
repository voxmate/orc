import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const engine = vi.hoisted(() => {
    const voxmate: any = {audio: {sound() {}, haptic() {}}};
    (globalThis as any).voxmate = voxmate;
    return voxmate;
});

import {IWorldClip, IWorldSourceOptions} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {flushMicrotasks} from "../testHelpers";
import {engineAssets, engineSynthesize} from "./engine";
import {FakeWorld} from "./fakeWorld";
import {IDirectorOptions, SpatialAudioDirector, VoiceMode} from "./SpatialAudioDirector";
import {IAssets, IDaySpec, ILineSpec, ISoundSpec, IWorldMapSpec, Synthesize, TUNING} from "./types";
import {WorldMap} from "./WorldMap";

// Two phases fit into the memory together with the sounds that stay, and three do not. Two still fit
// when their lines are live and last a third longer.
const LINES_PER_PHASE = 22;
const LINE_MS = 10_000;
const LIVE_MS = LINE_MS * 4 / 3;

const MAP: IWorldMapSpec = {
    name: "Village", bounds: [-40, -40, 40, 40], floor: "grass",
    walls: [], doors: [], rooms: [], areas: [], marks: [],
    landmarks: [
        {id: "fountain", name: "Fountain", x: 0, y: 0, sound: "core/water.ogg", volume: 0.8, refDistance: 8, maxDistance: 80},
        {id: "smithy", name: "Smithy", x: -20, y: -16, sound: "core/hammer.ogg"},
        {id: "church", name: "Church", x: 45, y: 42, sound: "core/bell.ogg", refDistance: 20}
    ]
};

const SOUNDS: ISoundSpec = {
    footsteps: {grass: "boot/grass.ogg", stone: "boot/stone.ogg"},
    doorOpen: "core/open.ogg", doorClose: "core/close.ogg", bump: "core/bump.ogg",
    bell: "core/bell.ogg", bellLandmark: "church"
};

function line(id: string, speaker: string = "smith"): ILineSpec {
    return {id, speaker, text: `[whispers] ${id}`, recording: `voices/${id}.ogg`};
}

const LINES = ["morning", "noon", "dusk", "night"].map(phase =>
    Array.from({length: LINES_PER_PHASE}, (_, i) => line(`${phase}_${i}`, i % 2 ? "smith" : "innkeeper")));

function dayOf(phases: ILineSpec[][]): IDaySpec {
    return {
        start: {},
        phases: phases.map((lines, i) => ({
            id: `phase_${i}`, name: `Phase ${i}`, durationMs: 90_000, walks: [],
            scenes: [
                {id: `first_${i}`, at: 35_000, cast: {}, lines: lines.slice(0, 10)},
                {id: `second_${i}`, at: 40_000, cast: {}, lines: lines.slice(10, 20), cover: lines.slice(20)}
            ]
        }))
    };
}

const ANSWERS = [line("answer_1"), line("answer_2")];
const AT = {x: 2, y: 3};

const assets = {
    prefetch: vi.fn<IAssets["prefetch"]>(),
    ensure: vi.fn<IAssets["ensure"]>()
};
const synthesize = vi.fn<Synthesize>();

let world: FakeWorld;
let director: SpatialAudioDirector;

beforeEach(() => {
    vi.useFakeTimers();
    world = engine.world = new FakeWorld();
    world.durationOf = () => LINE_MS;
    world.createObject("player", {y: -5});
    world.attachListener("player");
    world.createObject("innkeeper");
    world.createObject("smith", {x: 3});

    assets.prefetch.mockReset().mockResolvedValue(undefined);
    assets.ensure.mockReset().mockResolvedValue(undefined);
    synthesize.mockReset().mockImplementation(perform);
    direct();
});

afterEach(() => {
    director.dispose();
    vi.restoreAllMocks();
});

function direct(options: Partial<IDirectorOptions> = {}): SpatialAudioDirector {
    return director = new SpatialAudioDirector({
        map: new WorldMap(MAP),
        villagers: [
            {id: "innkeeper", name: "Marta", voice: "cast:woman_warm"},
            {id: "smith", name: "Garrick", voice: "cast:man_gruff"}
        ],
        voices: {narrator: "cast:narrator"},
        day: dayOf(LINES),
        sounds: SOUNDS,
        tuning: TUNING,
        durations: () => LINE_MS,
        extraSounds: ["core/hum.ogg"],
        assets,
        synthesize,
        ...options
    });
}

async function perform(text: string): Promise<IWorldClip> {
    return world.addClip(`live ${text}`, LIVE_MS);
}

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

// Every clip that is not one of the sounds that stay.
function voicesLoaded(): string[] {
    return world.loaded.filter(clip => !/^~(core|boot)\//.test(clip)).sort();
}

function linesIn(phases: number[]): ILineSpec[] {
    return ([] as ILineSpec[]).concat(...phases.map(phase => LINES[phase]));
}

function recorded(...phases: number[]): string[] {
    return linesIn(phases).map(({recording}) => `~${recording}`).sort();
}

function live(...phases: number[]): string[] {
    return linesIn(phases).map(({text}) => `live ${text}`).sort();
}

function optionsOf(source: string): IWorldSourceOptions {
    return world.sources.get(source)!.options;
}

function volumeOf(source: string): number {
    return world.sources.get(source)!.volume;
}

function soundOf(source: string): string {
    return world.clips.get(world.sources.get(source)!.clipId)!.asset;
}

function sourcesLike(prefix: string): string[] {
    return [...world.sources.keys()].filter(source => source.startsWith(prefix));
}

describe("the start", () => {

    test("asks for all files ahead of time in one call, in the order given", async () => {
        await direct().start(["core/*", "voices/act2/*", "voices/act1/*"]);
        await director.ensurePhase(2);
        await director.loadPhase(3);
        expect(assets.prefetch.mock.calls).toEqual([[["core/*", "voices/act2/*", "voices/act1/*"]]]);
    });

    test("does not depend on files arriving ahead of time", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        assets.prefetch.mockRejectedValue("unknown-asset");
        await director.start([]);
        expect(world.isPlaying("landmark:fountain")).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    test("loads what stays loaded while the player waits, so the loading sound may play", async () => {
        await director.start([]);
        expect(world.loaded.sort()).toEqual([
            "~boot/grass.ogg", "~boot/stone.ogg", "~core/bell.ogg", "~core/bump.ogg", "~core/close.ogg",
            "~core/hammer.ogg", "~core/hum.ogg", "~core/open.ogg", "~core/water.ogg"
        ]);
        expect(assets.ensure.mock.calls.every(call => call.length === 1)).toBe(true);
    });

    test("lets every landmark sound without an end, as the map says", async () => {
        await director.start([]);
        expect(optionsOf("landmark:fountain")).toEqual({x: 0, y: 0, loop: true, volume: 0.8, refDistance: 8, maxDistance: 80});
        expect(optionsOf("landmark:smithy")).toEqual({x: -20, y: -16, loop: true, volume: 1});
        await pass(10 * LINE_MS);
        expect(world.isPlaying("landmark:fountain")).toBe(true);
        expect(world.isPlaying("landmark:smithy")).toBe(true);
    });

    test("does not ring a bell that stands on the map", async () => {
        await director.start([]);
        expect(sourcesLike("landmark:")).toEqual(["landmark:fountain", "landmark:smithy"]);
    });

    test("can be tried again after it failed", async () => {
        assets.ensure.mockRejectedValue("offline");
        await expect(director.start([])).rejects.toBe("offline");
        await pass(0);
        expect(world.sources.size).toBe(0);

        assets.ensure.mockResolvedValue(undefined);
        await director.start([]);
        expect(world.isPlaying("landmark:fountain")).toBe(true);
    });
});

describe("loading a phase", () => {

    test("asks for each of its files without a sound, cover lines included", async () => {
        await director.loadPhase(1);
        expect(assets.ensure.mock.calls).toEqual(LINES[1].map(({recording}) => [recording, {loadingSound: false}]));
        expect(voicesLoaded()).toEqual(recorded(1));
    });

    test("first drops every phase but the one before", async () => {
        await director.ensurePhase(0);
        await director.loadPhase(1);

        const loadedAtFirst: string[][] = [];
        assets.ensure.mockImplementation(async () => {
            loadedAtFirst.push(voicesLoaded());
        });
        await director.loadPhase(2);
        expect(loadedAtFirst[0]).toEqual(recorded(1));
        expect(voicesLoaded()).toEqual(recorded(1, 2));
    });

    test("knows that the last phase comes before the first", async () => {
        await director.ensurePhase(3);
        await director.loadPhase(0);
        expect(voicesLoaded()).toEqual(recorded(3, 0));
        await director.loadPhase(1);
        expect(voicesLoaded()).toEqual(recorded(0, 1));
    });

    test("asks aloud for every missing file once the player waits, and joins the load that is running", async () => {
        const arrival = new ControllablePromise<void>();
        assets.ensure.mockReturnValue(arrival);
        const quiet = director.loadPhase(1);
        const awaited = director.ensurePhase(1);
        const aloud = assets.ensure.mock.calls.filter(call => call.length === 1).map(([name]) => name);
        expect(aloud).toEqual(LINES[1].map(({recording}) => recording));

        arrival.resolve();
        await Promise.all([quiet, awaited]);
        expect(world.called("loadClip")).toHaveLength(LINES_PER_PHASE);
    });

    test.each(["offline", "unavailable"])("says that a file is %s, and loads only that one the next time", async reason => {
        const {recording} = LINES[1][4];
        assets.ensure.mockImplementation(async name => {
            if (name === recording)
                throw reason;
        });
        await expect(director.loadPhase(1)).rejects.toBe(reason);
        await pass(0);

        assets.ensure.mockReset().mockResolvedValue(undefined);
        await director.ensurePhase(1);
        expect([...new Set(assets.ensure.mock.calls.map(([name]) => name))]).toEqual([recording]);
        expect(voicesLoaded()).toEqual(recorded(1));
    });

    // The schedule takes a phase that needs more than a few turns for one that the player has to wait for.
    test("is done almost at once when everything is there", async () => {
        await director.loadPhase(1);
        const ready = vi.fn();
        void director.ensurePhase(1).then(ready);
        await flushMicrotasks(5);
        expect(ready).toHaveBeenCalled();
    });

    test("leaves nothing behind when the phase is dropped before it has arrived", async () => {
        const arrival = new ControllablePromise<void>();
        assets.ensure.mockReturnValue(arrival);
        const loading = director.loadPhase(2);
        director.dropPhasesBut(0, 1);
        arrival.resolve();
        await loading;
        await pass(0);
        expect(world.loaded).toEqual([]);
    });

    test.each<VoiceMode>(["recorded", "live"])("never runs out of memory in two days with %s voices", async mode => {
        expect(LINES.length * LINES_PER_PHASE * LINE_MS).toBeGreaterThan(world.limitMs);
        const expected = mode === "live" ? live : recorded;

        director.voiceMode = mode;
        await director.start([]);
        await director.ensurePhase(0);
        for (let bell = 1; bell <= 2 * LINES.length; ++bell) {
            const [before, next] = [(bell - 1) % LINES.length, bell % LINES.length];
            await director.loadPhase(next);
            expect(voicesLoaded()).toEqual(expected(before, next));
        }
    });
});

describe("live voices", () => {

    beforeEach(() => {
        director.voiceMode = "live";
    });

    function ignoreWarnings() {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    }

    test("are made from the tagged text in the voice of each speaker, and leave the recordings alone", async () => {
        await director.openConversation([line("hello"), line("intro", "narrator")], AT);
        const options = {expressive: true, cacheScope: "shared", deviceFallback: false};
        expect(synthesize.mock.calls).toEqual([
            ["[whispers] hello", {voice: "cast:man_gruff", ...options}],
            ["[whispers] intro", {voice: "cast:narrator", ...options}]
        ]);
        expect(assets.ensure).not.toHaveBeenCalled();
    });

    test("have their own length", async () => {
        await director.loadPhase(0);
        expect(director.speak(LINES[0][0]).durationMs).toBe(LIVE_MS);
        expect(director.recordedMs(LINES[0][0])).toBe(LINE_MS);
    });

    test.each([
        ["offline", "offline"],
        ["unavailable", "unavailable"],
        ["an error", new Error("text can have up to 500 characters")]
    ])("give way to the recording for one line that fails with %s", async (_, reason) => {
        ignoreWarnings();
        synthesize.mockRejectedValueOnce(reason);
        await director.loadPhase(0);
        expect(synthesize).toHaveBeenCalledTimes(LINES_PER_PHASE);

        const [first, ...others] = LINES[0];
        expect(voicesLoaded()).toEqual([`~${first.recording}`, ...others.map(({text}) => `live ${text}`)].sort());
    });

    test.each([
        ["credits", "credits"],
        ["limit", "limit"],
        ["signed-out", "signed-out"],
        ["a refused permission", Object.assign(new Error("permission denied: voice-actor"), {
            name: "PermissionDeniedError", permission: "voice-actor"
        })]
    ])("are not tried for the rest of a phase after %s", async (_, reason) => {
        ignoreWarnings();
        synthesize.mockRejectedValue(reason);
        await director.loadPhase(0);
        expect(synthesize.mock.calls.length).toBeLessThanOrEqual(3); // as many as load at the same time
        expect(voicesLoaded()).toEqual(recorded(0));

        synthesize.mockImplementation(perform);
        await director.loadPhase(1);
        expect(voicesLoaded()).toEqual([...recorded(0), ...live(1)].sort());
    });

    test("that are refused while the player waits let the recordings play the loading sound", async () => {
        ignoreWarnings();
        synthesize.mockRejectedValue("credits");
        await director.ensurePhase(0);
        expect(assets.ensure.mock.calls.map(([name]) => name).sort()).toEqual(LINES[0].map(({recording}) => recording).sort());
        expect(assets.ensure.mock.calls.every(call => call.length === 1)).toBe(true);
    });

    test("count only for what is loaded after they are turned on", async () => {
        director.voiceMode = "recorded";
        await director.loadPhase(0);
        director.voiceMode = "live";
        await director.ensurePhase(0);
        await director.loadPhase(1);
        expect(voicesLoaded()).toEqual([...recorded(0), ...live(1)].sort());
        expect(director.speak(LINES[0][0]).durationMs).toBe(LINE_MS);
    });

    test("are not made for the rest of a phase once they are turned off", async () => {
        synthesize.mockImplementation(async text => {
            director.voiceMode = "recorded";
            return perform(text);
        });
        await director.loadPhase(0);
        expect(synthesize.mock.calls.length).toBeLessThanOrEqual(3);
        expect(voicesLoaded()).toHaveLength(LINES_PER_PHASE);
    });

    test("need a voice from the cast", async () => {
        await director.openConversation([line("boo", "ghost")], AT);
        expect(synthesize).not.toHaveBeenCalled();
        expect(voicesLoaded()).toEqual(["~voices/boo.ogg"]);
    });

    test("fall back to the recordings while the engine cannot make them", async () => {
        direct({synthesize: null}).voiceMode = "live";
        await director.loadPhase(0);
        expect(voicesLoaded()).toEqual(recorded(0));
    });
});

describe("a line in a scene", () => {

    const [LINE] = LINES[0];

    beforeEach(() => director.loadPhase(0));

    test("comes from its speaker, and its source stays until whoever waited for the end has asked about it", async () => {
        const {source, durationMs, done} = director.speak(LINE);
        expect(source).toBe("voice:morning_0");
        expect(durationMs).toBe(LINE_MS);
        expect(optionsOf(source)).toEqual({object: "innkeeper", refDistance: 1, maxDistance: TUNING.voiceMaxDistance});
        expect(world.isPlaying(source)).toBe(true);

        const loudness = done.then(() => world.querySource(source).loudness);
        await pass(LINE_MS);
        expect(await done).toEqual({finished: true});
        expect(await loudness).toBeCloseTo(0.2);
        expect(world.sources.has(source)).toBe(false);
    });

    test("can be stopped", async () => {
        const {source, done, stop} = director.speak(LINE);
        await pass(1000);
        stop();
        expect(world.sources.has(source)).toBe(false);
        expect(await done).toEqual({finished: false});
    });

    test("can be said again the next day", async () => {
        director.speak(LINE);
        await pass(LINE_MS);
        const again = director.speak(LINE);
        await pass(LINE_MS);
        expect(await again.done).toEqual({finished: true});
    });

    test("is all around the player when its speaker is nobody in the village", async () => {
        const narration = line("narration", "narrator");
        await direct({day: dayOf([[narration]])}).loadPhase(0);
        expect(optionsOf(director.speak(narration).source).object).toBe("player");
    });

    test("cannot be said before its phase is loaded", () => {
        expect(() => director.speak(LINES[2][0])).toThrow("'voices/dusk_0.ogg' is not loaded");
    });
});

describe("a conversation", () => {

    test("lowers the landmarks and leaves the villager at full level, although the villager is paused", async () => {
        await director.start([]);
        world.pauseObject("smith");
        const conversation = await director.openConversation(ANSWERS, AT);
        expect(volumeOf("landmark:fountain")).toBe(0.2);
        expect(volumeOf("landmark:smithy")).toBe(0.25);

        const answer = conversation.say(ANSWERS[0]);
        expect(optionsOf("voice:answer_1")).toEqual({...AT, refDistance: 1, maxDistance: TUNING.voiceMaxDistance});
        expect(volumeOf("voice:answer_1")).toBe(1);
        await pass(LINE_MS);
        expect(await answer).toEqual({finished: true});

        conversation.close();
        expect(volumeOf("landmark:fountain")).toBe(0.8);
        expect(volumeOf("landmark:smithy")).toBe(1);
        expect(world.ducking).toBe(1);
    });

    test("holds its answers only while it is open, and the loading sound may play for them", async () => {
        const conversation = await director.openConversation(ANSWERS, AT);
        expect(voicesLoaded()).toEqual(["~voices/answer_1.ogg", "~voices/answer_2.ogg"]);
        expect(assets.ensure.mock.calls.every(call => call.length === 1)).toBe(true);

        const answer = conversation.say(ANSWERS[1]);
        conversation.close();
        expect(await answer).toEqual({finished: false});
        expect(voicesLoaded()).toEqual([]);
    });

    test("does not unload a line that a phase needs as well", async () => {
        await director.loadPhase(0);
        const conversation = await director.openConversation([LINES[0][0]], AT);
        conversation.close();
        expect(voicesLoaded()).toEqual(recorded(0));
    });

    test("has one answer at a time, which hush() ends", async () => {
        const conversation = await director.openConversation(ANSWERS, AT);
        const first = conversation.say(ANSWERS[0]);
        const second = conversation.say(ANSWERS[1]);
        expect(await first).toEqual({finished: false});
        expect(sourcesLike("voice:")).toEqual(["voice:answer_2"]);

        conversation.hush();
        expect(await second).toEqual({finished: false});
        expect(sourcesLike("voice:")).toEqual([]);
        conversation.close();
    });

    test("can give the same answer twice in a row", async () => {
        const conversation = await director.openConversation(ANSWERS, AT);
        const twice = conversation.say(ANSWERS[0]).then(() => conversation.say(ANSWERS[0]));
        await pass(LINE_MS);
        expect(world.isPlaying("voice:answer_1")).toBe(true);
        await pass(LINE_MS);
        expect(await twice).toEqual({finished: true});
        conversation.close();
    });

    test("that cannot be loaded says why and leaves everything as it was", async () => {
        await director.start([]);
        assets.ensure.mockRejectedValue("offline");
        await expect(director.openConversation(ANSWERS, AT)).rejects.toBe("offline");
        await pass(0);
        expect(volumeOf("landmark:fountain")).toBe(0.8);
        expect(voicesLoaded()).toEqual([]);
    });

    test("lowers a bell that is still ringing too", async () => {
        await director.start([]);
        director.playEffect("core/bell.ogg", MAP.landmarks[2]);
        const conversation = await director.openConversation(ANSWERS, AT);
        expect(volumeOf("effect:1")).toBe(0.25);
        conversation.close();
        expect(volumeOf("effect:1")).toBe(1);
    });

    test("that is open before the landmarks have started keeps them low until it is over", async () => {
        const conversation = await director.openConversation(ANSWERS, AT);
        await director.start([]);
        expect(volumeOf("landmark:fountain")).toBe(0.2);
        conversation.close();
        expect(volumeOf("landmark:fountain")).toBe(0.8);
    });

    test("does not end another one by being closed twice", async () => {
        await director.start([]);
        const first = await director.openConversation(ANSWERS, AT);
        first.close();
        const second = await director.openConversation(ANSWERS, AT);
        first.close();
        expect(volumeOf("landmark:fountain")).toBe(0.2);
        expect(voicesLoaded()).toHaveLength(ANSWERS.length);
        second.close();
        expect(volumeOf("landmark:fountain")).toBe(0.8);
    });
});

describe("a menu", () => {

    test("lowers the whole scene until the last one is closed", () => {
        const closeMenu = director.duckForMenu();
        const closeSettings = director.duckForMenu();
        expect(world.ducking).toBe(0.25);

        closeMenu();
        closeMenu();
        expect(world.ducking).toBe(0.25);
        closeSettings();
        expect(world.ducking).toBe(1);
    });

    test.each([
        ["menu", 1, 0.2],
        ["conversation", 0.25, 0.8]
    ])("inside a conversation keeps its own level when the %s closes first", async (first, ducking, fountain) => {
        await director.start([]);
        const conversation = await director.openConversation(ANSWERS, AT);
        const closeMenu = director.duckForMenu();

        const closings = [closeMenu, conversation.close];
        if (first === "conversation")
            closings.reverse();
        closings[0]();
        expect(world.ducking).toBe(ducking);
        expect(volumeOf("landmark:fountain")).toBe(fountain);

        closings[1]();
        expect(world.ducking).toBe(1);
        expect(volumeOf("landmark:fountain")).toBe(0.8);
    });
});

describe("footsteps", () => {

    beforeEach(() => director.start([]));

    test("follow whoever walks, on the floor they walk on", () => {
        director.startFootsteps("smith", "grass");
        director.startFootsteps("player", "stone");
        expect(optionsOf("steps:smith")).toEqual({object: "smith", loop: true});
        expect(soundOf("steps:smith")).toBe("~boot/grass.ogg");
        expect(soundOf("steps:player")).toBe("~boot/stone.ogg");

        director.stopFootsteps("smith");
        expect(sourcesLike("steps:")).toEqual(["steps:player"]);
    });

    test("change with the floor, and run on when it stays the same", () => {
        director.startFootsteps("smith", "grass");
        world.forget();
        director.startFootsteps("smith", "grass");
        expect(world.calls).toEqual([]);

        director.startFootsteps("smith", "stone");
        expect(sourcesLike("steps:")).toEqual(["steps:smith"]);
        expect(soundOf("steps:smith")).toBe("~boot/stone.ogg");
        expect(world.isPlaying("steps:smith")).toBe(true);
    });

    test("are silent on a floor without a sound", () => {
        director.startFootsteps("smith", "grass");
        director.startFootsteps("smith", "carpet");
        expect(sourcesLike("steps:")).toEqual([]);
        director.startFootsteps("smith", "grass");
        expect(world.isPlaying("steps:smith")).toBe(true);
    });
});

describe("an effect", () => {

    beforeEach(() => director.start([]));

    test("is heard once from a point, from somebody, or as far as a landmark is", async () => {
        director.playEffect("core/open.ogg", {x: 1, y: 2});
        director.playEffect("core/hum.ogg", {object: "smith"});
        director.playEffect("core/bell.ogg", MAP.landmarks[2]);
        expect(optionsOf("effect:1")).toEqual({x: 1, y: 2});
        expect(optionsOf("effect:2")).toEqual({object: "smith"});
        expect(optionsOf("effect:3")).toEqual({x: 45, y: 42, refDistance: 20});

        await pass(LINE_MS);
        expect(sourcesLike("effect:")).toEqual([]);
    });

    test("without a place goes with the player", () => {
        director.playEffect("core/hum.ogg");
        expect(optionsOf("effect:1")).toEqual({object: "player"});
    });

    test("without a place is heard while the player is paused too", () => {
        world.pauseObject("player");
        director.playEffect("core/hum.ogg");
        expect(optionsOf("effect:1")).toEqual({x: 0, y: -5});
        expect(world.isPlaying("effect:1")).toBe(true);
    });

    test("has to be one of the sounds that stay loaded", () => {
        expect(() => director.playEffect("core/typo.ogg")).toThrow("'core/typo.ogg' is not loaded");
    });
});

describe("a loop that comes and goes", () => {

    beforeEach(() => director.start([]));

    test("plays from where it is until it is ended", async () => {
        const end = director.playLoop("core/hum.ogg", {object: "smith", volume: 0.5});
        expect(optionsOf("loop:1")).toEqual({object: "smith", loop: true, volume: 0.5});

        await pass(3 * LINE_MS);
        expect(world.isPlaying("loop:1")).toBe(true);

        end();
        expect(sourcesLike("loop:")).toEqual([]);
        end();
    });

    test("without a place goes with the player", () => {
        director.playLoop("core/hum.ogg");
        expect(optionsOf("loop:1")).toMatchObject({object: "player"});
    });

    test("is lowered by a conversation, also when it begins during one", async () => {
        director.playLoop("core/hum.ogg");
        const conversation = await director.openConversation(ANSWERS, AT);
        director.playLoop("core/open.ogg", {object: "smith", volume: 0.8});
        expect(volumeOf("loop:1")).toBe(0.25);
        expect(volumeOf("loop:2")).toBe(0.2);
        conversation.close();
        expect(volumeOf("loop:1")).toBe(1);
        expect(volumeOf("loop:2")).toBe(0.8);
    });
});

describe("dispose()", () => {

    test("stops everything and unloads every clip", async () => {
        await director.start([]);
        await director.loadPhase(0);
        const conversation = await director.openConversation(ANSWERS, AT);
        const {done} = director.speak(LINES[0][0]);
        director.startFootsteps("smith", "grass");
        director.playEffect("core/bell.ogg");

        director.dispose();
        expect(world.sources.size).toBe(0);
        expect(world.loaded).toEqual([]);
        expect(await done).toEqual({finished: false});
        expect(() => conversation.close()).not.toThrow();
    });

    test("leaves nothing behind when it comes while everything is loading", async () => {
        const arrival = new ControllablePromise<void>();
        assets.ensure.mockReturnValue(arrival);
        const loading = [director.start([]), director.loadPhase(0), director.openConversation(ANSWERS, AT)];
        director.dispose();
        arrival.resolve();
        await Promise.all(loading);
        await pass(0);
        expect(world.sources.size).toBe(0);
        expect(world.loaded).toEqual([]);
    });
});

describe("the engine's calls that have no typings yet", () => {

    afterEach(() => {
        delete engine.assets;
        delete engine.audio.synthesize;
    });

    test("are done without while the engine does not have them", async () => {
        await engineAssets().prefetch(["core/*"]);
        await engineAssets().ensure("core/bell.ogg", {loadingSound: false});
        expect(engineSynthesize()).toBeNull();
    });

    test("are used once it has them", async () => {
        engine.assets = assets;
        engine.audio.synthesize = synthesize;
        await engineAssets().ensure("core/bell.ogg");
        expect(assets.ensure).toHaveBeenCalledWith("core/bell.ogg");

        const options = {voice: "cast:narrator", expressive: true, cacheScope: "shared", deviceFallback: false} as const;
        await engineSynthesize()!("Hello", options);
        expect(synthesize).toHaveBeenCalledWith("Hello", options);
    });
});
