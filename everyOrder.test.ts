import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const DOUBLE_TAP = "tap", DOWN = "down", LEFT = "left", RIGHT = "right";

const hoisted = vi.hoisted(() => {
    const none = () => undefined;

    type Input = {kind: string, sequence: number, origin: number, isInterrupt: boolean, char?: string, gesture?: number};
    type Field = {text: string, sentWith: number | null, after: Input[]};
    type Request = {payload: any, lettersAfter: number, finish: (result: object) => void};

    const isLetter = (ui: Input) => ui.kind === "keyPress";

    const engine = {
        gestures: {} as Record<string, number>,
        lineMs: 2_000,
        lastSequence: 0,
        subscriber: none as (ui: any) => void,
        playing: null as {resolve: (result: object) => void} | null,
        spoken: [] as string[],
        givenToTheForm: [] as Input[],
        returning: [] as Input[],
        request: null as Request | null,
        field: null as Field | null,

        reset: () => Object.assign(engine, {playing: null, spoken: [], givenToTheForm: [], returning: [], request: null, field: null}),

        make: (key: string): Input => ({
            ...(engine.gestures[key] === undefined ? {kind: "keyPress", char: key, keyKind: 0, shift: false}
                : {kind: "gesture", gesture: engine.gestures[key], source: 0}),
            isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()
        }),

        arrive: (ui: Input) => {
            if (engine.field) return engine.giveToTheField(ui);
            engine.givenToTheForm.push(ui);
            const playing = engine.playing;
            engine.playing = null;
            playing?.resolve({interrupted: true, interruptionInput: {...ui, isInterrupt: true}});
            engine.subscriber({...ui, isInterrupt: !!playing});
        },

        giveToTheField: (ui: Input) => {
            const field = engine.field!;
            if (field.sentWith !== null) field.after.push(ui);
            else if (isLetter(ui)) field.text += ui.char;
            else if (ui.gesture === engine.gestures["tap"]) field.sentWith = ui.sequence;
        },

        openTheField: () => {
            const {payload, lettersAfter} = engine.request!;
            const {initialText, initial, typed} = payload.config ?? payload;
            const wasTyping = engine.givenToTheForm.some(ui => ui.sequence === lettersAfter && isLetter(ui));
            const later = engine.givenToTheForm.filter(ui => ui.sequence > lettersAfter);
            const firstLetter = later.findIndex(isLetter);
            engine.givenToTheForm = [];
            engine.field = {text: (initialText ?? initial ?? "") + (typed?.char ?? ""), sentWith: null, after: []};
            later.filter((_, i) => wasTyping || firstLetter >= 0 && i >= firstLetter).forEach(engine.giveToTheField);
        },

        closeTheField: () => {
            const {text, after} = engine.field!;
            const {finish} = engine.request!;
            const firstLetter = after.findIndex(isLetter);
            const isAChoice = (ui: Input) => ui.gesture === engine.gestures["tap"] || ui.gesture === engine.gestures["right"];
            const handedOver = after.filter((ui, i) => !isAChoice(ui) || firstLetter >= 0 && i > firstLetter);
            engine.field = null;
            engine.request = null;
            finish({
                timeTaken: 1, code: 0, data: text,
                ownInputsFrom: handedOver[0]?.sequence ?? engine.lastSequence + 1,
                handedOverUpTo: handedOver.at(-1)?.sequence ?? null
            });
            for (const ui of handedOver)
                setTimeout(() => engine.arriveAgain(ui), 0);
        },

        arriveAgain: (ui: Input) => {
            if (engine.field) return engine.giveToTheField(ui);
            engine.givenToTheForm.push(ui);
            engine.subscriber({...ui, isInterrupt: false, origin: Date.now()});
        },

        comesBack: (fields: object) => {
            const returning = {...fields, isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()} as Input;
            engine.returning.push(returning);
            return returning.sequence;
        }
    };

    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {
            telemetry: {error: none},
            goto: (_ident: string, payload: any, _version: number, lettersAfter: number) => {
                let finish: (result: object) => void = none;
                const closing = new Promise(resolve => finish = resolve);
                engine.request = {payload, lettersAfter, finish};
                return Object.assign(closing, {cancel: none});
            }
        },
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            subscribe: (handler: (ui: any) => void) => {
                engine.subscriber = handler;
                return none;
            },
            rejectKey: (char: string) => engine.comesBack({kind: "keyPress", char, keyKind: 0, shift: false}),
            rejectGesture: (gesture: number) => engine.comesBack({kind: "gesture", gesture, source: 0}),
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {
            sound: none, haptic: none, say: (text: any) => {
                engine.spoken.push(typeof text === "string" ? text : text.text);
                let finish: (result: object) => void = none;
                const line = new Promise(resolve => finish = resolve);
                const playing = {resolve: finish};
                engine.playing = playing;
                setTimeout(() => {
                    if (engine.playing !== playing) return;
                    engine.playing = null;
                    finish({interrupted: false});
                }, engine.lineMs);
                return Object.assign(line, {cancel: none});
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return engine;
});

import {Gesture} from "@voxmate/voxmate";
import {Orchestrator} from "./orc";
import {RichActivity} from "./RichActivity";

Object.assign(hoisted.gestures, {
    [DOUBLE_TAP]: Gesture.DoubleTap, [DOWN]: Gesture.Down, [LEFT]: Gesture.Left, [RIGHT]: Gesture.Right
});

class TopActivityOrchestrator extends Orchestrator {
    private turn: any;

    override getContext(): any {
        return {activity: this.getTopActivity(), turn: this.turn};
    }

    override async wrap(context: any, fn: () => any): Promise<any> {
        const previous = this.turn;
        this.turn = context.turn;
        try {
            return await fn();
        } finally {
            this.turn = previous;
        }
    }
}

const EVERYTHING_READ_MS = 20_000;
const FIELDS = ["Code", "Again", "Last"];

function range(from: number, to: number): number[] {
    return Array.from({length: to - from + 1}, (_, i) => from + i);
}

function everyOrderOf(keys: string[], field = 0, after = 0): number[][] {
    const places = (key: string) => keys.flatMap((other, i) => other === key ? [i + 1] : []);
    const isSent = places(DOUBLE_TAP);
    const begins = [1, ...places(DOWN).map(place => place + 1)];
    return range(Math.max(after, begins[field]), keys.length).flatMap(opens =>
        field === begins.length - 1 ? [[opens]] : range(Math.max(opens, isSent[field]), keys.length).flatMap(closes =>
            everyOrderOf(keys, field + 1, closes).map(later => [opens, closes, ...later])));
}

async function pass(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let ui = hoisted.returning.shift(); ui; ui = hoisted.returning.shift()) {
        hoisted.subscriber(ui);
        await vi.advanceTimersByTimeAsync(0);
    }
}

async function until(what: string, isSo: () => boolean) {
    for (let waited = 0; !isSo(); waited += 100) {
        if (waited > EVERYTHING_READ_MS) throw new Error(`${what} never happened`);
        await pass(100);
    }
}

async function openTheField() {
    await until("a field was asked for", () => !!hoisted.request);
    hoisted.openTheField();
    await pass(0);
}

async function closeTheField() {
    await until("a field was sent", () => hoisted.field?.sentWith != null);
    hoisted.closeTheField();
    await pass(0);
}

async function press(key: string, thenWaits = false) {
    hoisted.arrive(hoisted.make(key));
    await pass(thenWaits ? EVERYTHING_READ_MS : 0);
}

async function finishSlowly(isLastFieldEmpty: boolean) {
    await pass(EVERYTHING_READ_MS);
    if (isLastFieldEmpty) {
        await press(DOWN, true);
        await press("z", true);
        await openTheField();
        await press(DOUBLE_TAP, true);
        await closeTheField();
        await pass(EVERYTHING_READ_MS);
    }
    await press(DOWN, true);
    await press(RIGHT, true);
}

async function fillIn(keys: string[], order: number[], waitsAfter: (key: number) => boolean, field: object): Promise<string> {
    let answers: Record<string, unknown> | null | undefined;
    void new TopActivityOrchestrator().start(class extends RichActivity<void> {
        protected override async run(): Promise<void> {
            const fields = Object.fromEntries(FIELDS.map(name => [name, {type: "text" as const, name, require: "yes" as const, ...field}]));
            answers = await this.fillForm({prompt: "Your code", fields}) ?? null;
        }
    }).catch(() => undefined);
    await pass(waitsAfter(0) ? EVERYTHING_READ_MS : 10);

    try {
        for (const [i, key] of keys.entries()) {
            await press(key, waitsAfter(i + 1));
            for (const [gate, afterKey] of order.entries())
                if (afterKey === i + 1) await (gate % 2 ? closeTheField() : openTheField());
        }
        await closeTheField();
        await finishSlowly(order.length < 2 * FIELDS.length - 1);
    } catch (e) {
        return `${(e as Error).message}, heard ${hoisted.spoken.slice(-3).join(" | ")}`;
    }
    const wrong = hoisted.spoken.filter(line => line.includes("not set"));
    if (answers && !wrong.length) return FIELDS.map(name => answers![name]).join(" ");
    return `${wrong[0] ?? "never sent"}, heard ${hoisted.spoken.slice(-4).join(" | ")}`;
}

async function leave() {
    for (let tries = 0; Orchestrator.global; ++tries) {
        if (tries > 20) throw new Error(`the form never closes, heard ${hoisted.spoken.slice(-3).join(" | ")}`);
        if (hoisted.request && !hoisted.field) await openTheField();
        else if (hoisted.field?.sentWith === null) await press(DOUBLE_TAP);
        else if (hoisted.field) await closeTheField();
        else if (hoisted.spoken.at(-1) !== "No") await press(LEFT, true);
        else {
            await press(DOWN, true);
            await press(RIGHT, true);
        }
    }
    hoisted.reset();
}

const hasAskedFirst = () => hoisted.spoken.includes("Leave without saving?");

async function walk(keys: string[], field: object, pausesAfterSingleKeys: boolean, expected = "ab cd z", isAlsoRight = () => false) {
    const wrong: string[] = [];
    const choices = [0, 2 ** (keys.length + 1) - 1, ...pausesAfterSingleKeys ? range(0, keys.length).map(key => 2 ** key) : []];
    let walked = 0;
    for (const order of everyOrderOf(keys))
        for (const choice of choices) {
            const result = await fillIn(keys, order, key => !!(choice >> key & 1), field);
            walked++;
            if (result !== expected && !isAlsoRight())
                wrong.push(`${order.join(" ")}, waits ${choice.toString(2).padStart(keys.length + 1, "0")}: ${result}`);
            await leave();
        }
    return {walked, wrong: wrong.length, first: wrong.slice(0, 12)};
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(async () => {
    await leave();
    vi.useRealTimers();
});

const TWO_FIELDS = ["a", "b", DOUBLE_TAP, DOWN, "c", "d", DOUBLE_TAP];
const THREE_FIELDS = ["a", DOUBLE_TAP, DOWN, "c", DOUBLE_TAP, DOWN, "e", DOUBLE_TAP];
const WITH_A_SWIPE_LEFT = ["a", "b", DOUBLE_TAP, DOWN, "c", LEFT, "d", DOUBLE_TAP];

describe("whenever fields open and close while somebody types, every key goes where it goes if they wait", () => {

    test("in a text field, without a pause, with one after every key, and with one after a single key", async () => {
        expect(await walk(TWO_FIELDS, {}, true)).toEqual({walked: 10 * 55, wrong: 0, first: []});
    }, 120_000);

    test("in three fields, and the words keep the order in which they were typed", async () => {
        expect(await walk(THREE_FIELDS, {}, false, "a c e")).toEqual({walked: 2 * 377, wrong: 0, first: []});
    }, 120_000);

    test("on a dial pad", async () => {
        expect(await walk(TWO_FIELDS, {useDialPad: true}, false)).toMatchObject({wrong: 0, first: []});
    }, 60_000);

    test("and a swipe left between two letters never closes the form without a question", async () => {
        expect(await walk(WITH_A_SWIPE_LEFT, {}, false, "ab cd z", hasAskedFirst)).toMatchObject({wrong: 0, first: []});
    }, 60_000);
});
