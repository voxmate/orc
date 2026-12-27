import {afterEach, beforeEach, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const none = () => undefined;
    const engine = {
        lastSequence: 0,
        claimed: [] as number[],
        subscriber: none as (ui: any) => void,
        playing: null as any,
        spoken: [] as string[],
        sounds: [] as number[],
        isSilent: false,
        swipe: (gesture: number) => {
            const ui = {kind: "gesture", gesture, source: 0, isInterrupt: false, sequence: ++engine.lastSequence, origin: Date.now()};
            const playing = engine.claimed.includes(gesture) ? null : engine.playing;
            if (playing) engine.playing = null;
            playing?.resolve({playedToCompletion: false, interrupted: true, interruptionInput: {...ui, isInterrupt: true}});
            engine.subscriber({...ui, isInterrupt: !!playing});
        }
    };
    (globalThis as Record<string, unknown>)["localStorage"] = {getItem: () => null, setItem: none};
    (globalThis as Record<string, unknown>)["voxmate"] = {
        environment: {info: () => ({device: {platform: "simulator"}, features: ["beta-update-6"]})},
        system: {telemetry: {error: none}},
        settings: {getVoxmateSettings: async () => ({enableHapticFeedbackOnMenuOptions: false})},
        events: {subscribe: () => none},
        input: {
            subscribe: (handler: (ui: any) => void) => {
                engine.subscriber = handler;
                return none;
            },
            setVoiceInputMode: none,
            setGestureScopingIntent: (gestures: number[]) => {
                engine.claimed = gestures;
            },
            setCommandScopingIntent: none,
            setRecordingScopingIntent: none
        },
        audio: {
            sound: (sound: number) => engine.sounds.push(sound), haptic: none, say: (text: any) => {
                const line = typeof text === "string" ? text : text.text;
                engine.spoken.push(line);
                const promise: any = new Promise((resolve, reject) => {
                    if (engine.isSilent) return reject("tts-error");
                    const playing = {resolve};
                    engine.playing = playing;
                    setTimeout(() => {
                        if (engine.playing !== playing) return;
                        engine.playing = null;
                        resolve({playedToCompletion: true, interrupted: false, interruptionInput: null});
                    }, 2_000);
                });
                promise.cancel = none;
                return promise;
            }
        },
        task: {hold: () => none, delay: (ms: number) => Object.assign(new Promise(resolve => setTimeout(resolve, ms)), {cancel: none})}
    };
    return engine;
});

import {Gesture, Sound} from "@voxmate/voxmate";
import {Orchestrator} from "./orc";
import {RollActivity} from "./RollActivity";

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

let answer: boolean | undefined;

async function ask(...options: Parameters<RollActivity["confirm"]>) {
    void new TopActivityOrchestrator().start(class extends RollActivity<void> {
        protected override async run(): Promise<void> {
            answer = await this.confirm(...options);
        }
    }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
}

async function swipe(gesture: Gesture) {
    hoisted.spoken.length = 0;
    hoisted.swipe(gesture);
    await vi.advanceTimersByTimeAsync(100);
    return hoisted.spoken;
}

beforeEach(() => {
    vi.useFakeTimers();
    answer = undefined;
    hoisted.spoken.length = 0;
    hoisted.sounds.length = 0;
    hoisted.isSilent = false;
});

afterEach(async () => {
    while (Orchestrator.global) {
        Orchestrator.global.getTopActivity()?.end();
        await vi.advanceTimersByTimeAsync(100);
    }
    vi.useRealTimers();
});

for (const [form, asMenu, next] of [["a question", false, "Swipe right to confirm"], ["a menu", true, "Yes"]] as const)
    for (const [choice, gesture] of [["swipe right", Gesture.Right], ["double tap", Gesture.DoubleTap]] as const)
        test(`${form} goes on under a ${choice}, which counts once the question is over`, async () => {
            await ask("Delete it?", false, asMenu);
            expect(await swipe(gesture)).toEqual([]);
            expect(hoisted.sounds).toEqual([Sound.SoftClick]);
            await vi.advanceTimersByTimeAsync(1_500);
            expect(hoisted.spoken).toEqual([next]);
            expect(answer).toBeUndefined();

            await swipe(gesture);
            expect(answer).toBe(true);
        });

test("a swipe left is a no at any time", async () => {
    await ask("Delete it?");
    expect(await swipe(Gesture.Left)).toEqual([]);
    expect(answer).toBe(false);
});

test("a question that something else cut off is read again", async () => {
    await ask("Delete it?");
    expect(await swipe(Gesture.Down)).toEqual(["Delete it?"]);
    await swipe(Gesture.Right);
    expect(answer).toBeUndefined();
});

test("whoever asks to hear it again can answer at once", async () => {
    await ask("Delete it?");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await swipe(Gesture.Down)).toEqual(["Delete it?"]);
    await swipe(Gesture.Right);
    expect(answer).toBe(true);
});

test("a question that the phone can't play is a no", async () => {
    hoisted.isSilent = true;
    await ask("Delete it?");
    await swipe(Gesture.Right);
    expect(answer).toBe(false);
    expect(hoisted.sounds).toContain(Sound.Bad);
});

test("a harmless question can be answered at once", async () => {
    await ask("Another game?", false, false, {canAnswerAtOnce: true});
    await swipe(Gesture.Right);
    expect(answer).toBe(true);
});

test("after a question a swipe right cuts speech off again", async () => {
    await ask("Delete it?");
    expect(hoisted.claimed).toContain(Gesture.Right);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hoisted.claimed).toEqual([Gesture.CircleClockwise]);
});
