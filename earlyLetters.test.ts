import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const none = () => undefined;
    const engine = {
        letters: [] as {sequence: number, char: string}[],
        lineMs: 2_000,
        lastSequence: 0,
        subscriber: none as (ui: any) => void,
        playing: null as any,
        spoken: [] as string[],
        afterLine: {} as Record<string, () => void>,
        opened: [] as {ident: string, typed: string, lettersAfter: number}[],
        input: (fields: object) => ({...fields, isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()}),
        press: (char: string) => {
            const ui = engine.input({kind: "keyPress", char, keyKind: 0, shift: false});
            engine.letters.push({sequence: ui.sequence, char});
            return ui;
        },
        slipIn: (ui: any) => {
            if (!engine.opened.length) engine.subscriber(ui);
        },
        deliver: (ui: any) => {
            if (engine.opened.length) return;
            const playing = engine.playing;
            engine.playing = null;
            playing?.resolve({interrupted: true, interruptionInput: {...ui, isInterrupt: true}});
            engine.subscriber({...ui, isInterrupt: !!playing});
        }
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {
            telemetry: {error: none},
            goto: (ident: string, payload: any, _version: number, lettersAfter: number) => {
                engine.opened.push({ident, typed: payload.config?.typed?.char ?? "", lettersAfter});
                return Object.assign(new Promise(none), {cancel: none});
            }
        },
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            subscribe: (handler: (ui: any) => void) => {
                engine.subscriber = handler;
                return none;
            },
            rejectKey: (char: string) => {
                const returning = engine.input({kind: "keyPress", char, keyKind: 0, shift: false});
                setTimeout(() => engine.subscriber(returning), 0);
                return returning.sequence;
            },
            setVoiceInputMode: none,
            setGestureScopingIntent: none,
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {
            sound: none, haptic: none, say: (text: any) => {
                const line = typeof text === "string" ? text : text.text;
                engine.spoken.push(line);
                let finish: any;
                const promise: any = new Promise(resolve => finish = resolve);
                const playing = {resolve: finish};
                engine.playing = playing;
                setTimeout(() => {
                    if (engine.playing !== playing) return;
                    engine.playing = null;
                    engine.afterLine[line]?.();
                    finish({interrupted: false});
                }, engine.lineMs);
                promise.cancel = none;
                return promise;
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return engine;
});

import {Gesture} from "@voxmate/voxmate";
import {Orchestrator} from "./orc";
import {PickerRejectedInput} from "./pickers";
import {RichActivity} from "./RichActivity";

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

const FIELDS = {
    "a text field": {},
    "a private field": {sensitive: true},
    "a dial pad": {useDialPad: true},
    "a private dial pad": {sensitive: true, useDialPad: true},
};
const LINE_MS = hoisted.lineMs;
const LINES = ["Your code", "Code", "Required empty text field", "Swipe right to set"];

async function open(field: object, preparesFor = 0) {
    void new TopActivityOrchestrator().start(class extends RichActivity<void> {
        protected override async run(): Promise<void> {
            if (preparesFor) await this.freeze(this.delay(preparesFor));
            await this.fillForm({prompt: "Your code", fields: {code: {type: "text", name: "Code", require: "yes", ...field}}});
        }
    }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
}

async function type(text: string) {
    for (const letter of [...text].map(hoisted.press)) {
        hoisted.deliver(letter);
        await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(200);
}

async function close() {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await vi.advanceTimersByTimeAsync(100);
    }
    Object.assign(hoisted, {letters: [], spoken: [], opened: [], afterLine: {}, playing: null});
}

const received = () => hoisted.opened.map(({ident, typed, lettersAfter}) => {
    const later = hoisted.letters.filter(letter => letter.sequence > lettersAfter).map(letter => letter.char);
    return {ident, text: typed + later.join("")};
});

function randomFrom(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), state | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
    };
}

async function typeAtAnyMoment(text: string, random: (limit: number) => number) {
    for (const letter of [...text].map(hoisted.press)) {
        if (random(4)) hoisted.deliver(letter);
        else hoisted.slipIn(letter);
        await vi.advanceTimersByTimeAsync(random(random(3) ? 40 : 4_000));
    }
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(async () => {
    await close();
    vi.useRealTimers();
});

for (const [name, field] of Object.entries(FIELDS)) {

    const ident = "useDialPad" in field ? "dialpad" : "editor";

    describe(`whoever knows a form with ${name}`, () => {

        test.each(LINES.map((line, index) => [line, index] as const))("can type over '%s'", async (line, index) => {
            await open(field);
            await vi.advanceTimersByTimeAsync(index * LINE_MS + 500);
            expect(hoisted.spoken.at(-1)).toBe(line);

            await type("4711");
            expect(received()).toEqual([{ident, text: "4711"}]);
            expect(hoisted.spoken).toHaveLength(index + 1);
        });

        test.each(LINES)("can press a key right after '%s'", async line => {
            hoisted.afterLine[line] = () => hoisted.deliver(hoisted.press("4"));
            await open(field);
            await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS + 500);
            expect(received()).toEqual([{ident, text: "4"}]);
        });

        test.each(LINES)("loses no key that arrives long after a later one has cut '%s' short", async line => {
            await open(field);
            while (hoisted.spoken.at(-1) !== line)
                await vi.advanceTimersByTimeAsync(100);
            const [first, second] = [..."47"].map(hoisted.press);
            const playing = hoisted.playing;
            hoisted.playing = null;
            playing.resolve({interrupted: true, interruptionInput: {...second, isInterrupt: true}});
            await vi.advanceTimersByTimeAsync(1_000);

            hoisted.slipIn(first);
            hoisted.slipIn({...second, isInterrupt: true});
            await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS);
            expect(received()).toEqual([{ident, text: "47"}]);
        });

        test("goes on when the key that cut a line short never arrives", async () => {
            await open(field);
            const playing = hoisted.playing;
            hoisted.playing = null;
            playing.resolve({interrupted: true, interruptionInput: {...hoisted.press("4"), isInterrupt: true}});
            await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS + 1_000);
            expect(hoisted.opened).toEqual([]);
            expect(hoisted.spoken).toEqual(LINES);
        });

        test("can type before the form has opened", async () => {
            await open(field, 1_000);
            await type("4711");
            await vi.advanceTimersByTimeAsync(1_000);
            expect(received()).toEqual([{ident, text: "4711"}]);
            expect(hoisted.spoken).toEqual([]);
        });

        test("can type at any moment, and every letter arrives once and in order", async () => {
            for (let seed = 1; seed <= 100; ++seed) {
                const random = randomFrom(seed);
                await open(field, random(3) ? 0 : 1 + random(1_400));
                await vi.advanceTimersByTimeAsync(random((LINES.length + 1) * LINE_MS));
                await typeAtAnyMoment("correct horse", random);
                await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS);
                expect({seed, received: received()}).toEqual({seed, received: [{ident, text: "correct horse"}]});
                await close();
            }
        });
    });
}

test("whoever types over the title of a menu that takes letters searches at once", async () => {
    let first: unknown;
    void new TopActivityOrchestrator().start(class extends RichActivity<void> {
        protected override async run(): Promise<void> {
            const menu = this.roll().setTitle("Stations");
            menu.add("Jazz");
            await menu.run({throwRejectedInput: true}).catch(e => {
                if (!(e instanceof PickerRejectedInput)) throw e;
                first = e.ui;
            });
        }
    }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    hoisted.deliver(hoisted.press("r"));
    await vi.advanceTimersByTimeAsync(100);
    expect(first).toMatchObject({kind: "keyPress", char: "r"});
    expect(hoisted.spoken).toEqual(["Stations"]);
});

test("a swipe over the first line of a form only skips that line", async () => {
    await open({});
    hoisted.deliver(hoisted.input({kind: "gesture", gesture: Gesture.Right, source: 0}));
    await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS);
    expect(hoisted.opened).toEqual([]);
    expect(hoisted.spoken).toEqual(LINES);
});
