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
        opened: [] as {ident: string, text: string}[],
        input: (fields: object) => ({...fields, isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()}),
        press: (char: string) => {
            const ui = engine.input({kind: "keyPress", char, keyKind: 0, shift: false});
            engine.letters.push({sequence: ui.sequence, char});
            return ui;
        },
        deliver: (ui: any) => {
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
                const later = engine.letters.filter(letter => letter.sequence > lettersAfter).map(letter => letter.char);
                engine.opened.push({ident, text: (payload.config?.typed?.char ?? "") + later.join("")});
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

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(hoisted, {letters: [], spoken: [], opened: [], afterLine: {}, playing: null});
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await vi.advanceTimersByTimeAsync(100);
    }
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
            expect(hoisted.opened).toEqual([{ident, text: "4711"}]);
            expect(hoisted.spoken).toHaveLength(index + 1);
        });

        test.each(LINES)("can press a key right after '%s'", async line => {
            hoisted.afterLine[line] = () => hoisted.deliver(hoisted.press("4"));
            await open(field);
            await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS + 500);
            expect(hoisted.opened).toEqual([{ident, text: "4"}]);
        });

        test("can type before the form has opened", async () => {
            await open(field, 1_000);
            await type("4711");
            await vi.advanceTimersByTimeAsync(1_000);
            expect(hoisted.opened).toEqual([{ident, text: "4711"}]);
            expect(hoisted.spoken).toEqual([]);
        });
    });
}

test("a swipe over the first line of a form only skips that line", async () => {
    await open({});
    hoisted.deliver(hoisted.input({kind: "gesture", gesture: Gesture.Right, source: 0}));
    await vi.advanceTimersByTimeAsync(LINES.length * LINE_MS);
    expect(hoisted.opened).toEqual([]);
    expect(hoisted.spoken).toEqual(LINES);
});
