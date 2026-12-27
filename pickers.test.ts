import {beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const sounds: number[] = [];
    const voxmate = {
        audio: {
            sound(sound: number) {
                sounds.push(sound);
            },
            haptic() {
            }
        }
    };
    (globalThis as Record<string, unknown>)["voxmate"] = voxmate;
    return {sounds};
});

import {Gesture, Sound, UserInput, UserInputSource} from "@voxmate/voxmate";
import {Activity} from "./orc";
import {
    IActivityDeclaration,
    IPickerConfig,
    PickerBreakLoopToken,
    PickerGotoIndex,
    PickerRejectedInput,
    PickOneActivity,
    PickVisitActivity
} from "./pickers";

function gesture(g: Gesture): UserInput {
    return {kind: "gesture", gesture: g, source: UserInputSource.Touch, sequence: 0, isInterrupt: false, origin: 0};
}

function command(transcript: string): UserInput {
    return {kind: "command", transcript: transcript, sequence: 0, isInterrupt: false, origin: 0};
}

class RejectionSink {
    readonly received: UserInput[] = [];

    offer(ui: UserInput) {
        this.received.push(ui);
    }
}

type ProbeScript = {
    announced: (UserInput | null)[];
    blocking: UserInput[];
};

class ProbePicker extends PickOneActivity<any> {

    readonly visits: number[] = [];
    private stopped = false;

    constructor(items: any[], config: IPickerConfig<any>, private readonly script: ProbeScript) {
        super({
            disableHapticFeedback: true,
            sayGroup: async (_item, idx) => {
                this.visits.push(idx);
                if (this.script.announced.length === 0) {
                    this.stopped = true;
                    return null;
                }
                return this.script.announced.shift()!;
            },
            ...config
        }, items);
    }

    override get isActive(): boolean {
        return !this.stopped;
    }

    override async get(): Promise<UserInput> {
        if (this.script.blocking.length === 0) {
            this.stopped = true;
            return gesture(Gesture.Down);
        }
        return this.script.blocking.shift()!;
    }

    async drive(): Promise<any> {
        return await this.pick(this.items, this.config);
    }
}

function items(n: number): IActivityDeclaration[] {
    return Array.from({length: n}, (_, i) => ({item: {name: `item${i}`}, run: () => null as any}));
}

beforeEach(() => {
    hoisted.sounds.length = 0;
});

Object.defineProperty(PickOneActivity.prototype, "orchestrator", {value: {readOn: () => undefined, waitingFor: () => [], strikeWhatChoosesUnheard: () => undefined}});

describe("picker rejection forwarding", () => {

    test("an interrupting non-gesture input is forwarded upstream exactly once", async () => {
        const sink = new RejectionSink();
        const barge = command("open settings");
        const picker = new ProbePicker(items(3), {upstreamRejectedInput: sink as unknown as Activity},
            {announced: [barge], blocking: []});

        await picker.drive();

        expect(sink.received).toEqual([barge]);
    });

    test("a blocking non-gesture input is forwarded upstream exactly once", async () => {
        const sink = new RejectionSink();
        const typed = command("search");
        const picker = new ProbePicker(items(3), {upstreamRejectedInput: sink as unknown as Activity},
            {announced: [null], blocking: [typed]});

        await picker.drive();

        expect(sink.received).toEqual([typed]);
    });

    test("gestures are never forwarded upstream", async () => {
        const sink = new RejectionSink();
        const picker = new ProbePicker(items(3), {upstreamRejectedInput: sink as unknown as Activity},
            {announced: [null, null], blocking: [gesture(Gesture.Down), gesture(Gesture.Up)]});

        await picker.drive();

        expect(sink.received).toEqual([]);
    });

    test("throwRejectedInput surfaces the offending input", async () => {
        const barge = command("open settings");
        const picker = new ProbePicker(items(3), {throwRejectedInput: true},
            {announced: [barge], blocking: []});

        const thrown = await picker.drive().catch(e => e);

        expect(thrown).toBeInstanceOf(PickerRejectedInput);
        expect((thrown as PickerRejectedInput).ui).toBe(barge);
    });
});

describe("picker index totality", () => {

    test("an out-of-range starting position lands on a real item instead of crashing", async () => {
        const picker = new ProbePicker(items(3), {startingPosition: -1},
            {announced: [], blocking: []});

        await picker.drive();

        expect(picker.visits).toEqual([2]);
    });

    test("a starting position past the end lands on a real item instead of crashing", async () => {
        const picker = new ProbePicker(items(3), {startingPosition: 7},
            {announced: [], blocking: []});

        await picker.drive();

        expect(picker.visits).toEqual([1]);
    });

    test("an empty item list yields nothing instead of crashing", async () => {
        const picker = new ProbePicker([], {}, {announced: [], blocking: []});

        expect(await picker.drive()).toBeUndefined();
        expect(picker.visits).toEqual([]);
    });

    test("an empty visit list yields nothing instead of crashing", async () => {
        const activity = new PickVisitActivity([], {});
        Object.defineProperty(activity, "isActive", {get: () => true});
        Object.defineProperty(activity, "ended", {get: () => false});

        expect(await (activity as any).run()).toBeNull();
    });

    test("a goto token with an out-of-range index does not crash the loop", async () => {
        const declarations = items(3);
        let thrownOnce = false;
        const visited: number[] = [];
        const activity = new PickVisitActivity(declarations, {
            breakKey: 42,
            disableHapticFeedback: true,
            sayGroup: async (_item, idx) => {
                visited.push(idx);
                if (!thrownOnce) {
                    thrownOnce = true;
                    throw new PickerGotoIndex(42, -1);
                }
                return null;
            }
        });

        const stop = {value: false};
        Object.defineProperty(activity, "isActive", {get: () => !stop.value});
        Object.defineProperty(activity, "ended", {get: () => stop.value});
        (activity as any).get = async () => {
            stop.value = true;
            return gesture(Gesture.Down);
        };

        await (activity as any).pickloop(declarations, (activity as any).config, async () => undefined, false);

        expect(visited).toEqual([0, 2]);
    });
});

describe("picker selection", () => {

    test("a double tap on an expandable entry runs the expansion", async () => {
        const ran: string[] = [];
        const declarations: IActivityDeclaration[] = [{
            item: {name: "a"},
            run: () => {
                ran.push("run");
                return null as any;
            },
            expand: () => {
                ran.push("expand");
                return null as any;
            }
        }];

        const activity = new PickVisitActivity(declarations, {});
        let served = 0;
        (activity as any).config.sayGroup = async () => {
            served++;
            return served === 1 ? gesture(Gesture.DoubleTap) : null;
        };

        const stop = {value: false};
        Object.defineProperty(activity, "isActive", {get: () => !stop.value});
        Object.defineProperty(activity, "ended", {get: () => stop.value});
        (activity as any).get = async () => {
            stop.value = true;
            return gesture(Gesture.Down);
        };
        (activity as any).exec = async () => {
            stop.value = true;
            return undefined;
        };

        await (activity as any).run();

        expect(ran).toEqual(["expand"]);
    });

    test("breakLoop unwinds the visit loop with its value", async () => {
        const declarations = items(2);
        const activity = new PickVisitActivity(declarations, {disableHapticFeedback: true});

        let served = 0;
        (activity as any).config.sayGroup = async () => {
            served++;
            return served === 1 ? gesture(Gesture.Right) : null;
        };
        Object.defineProperty(activity, "isActive", {get: () => true});
        Object.defineProperty(activity, "ended", {get: () => false});
        (activity as any).exec = async () => {
            activity.breakLoop("stopped");
        };

        expect(await (activity as any).run()).toBe("stopped");
    });

    test("an inner picker does not swallow an outer picker's breakLoop", async () => {
        const outer = new PickVisitActivity(items(1), {});
        const inner = new PickVisitActivity(items(1), {});
        const declarations = items(1);

        Object.defineProperty(inner, "ended", {get: () => false});
        (inner as any).pick = async () => ({item: declarations[0], by: gesture(Gesture.Right)});

        const escaped = await (inner as any)
            .pickloop(declarations, {}, async () => outer.breakLoop("outer value"), false)
            .catch((e: any) => e);

        expect(escaped).toBeInstanceOf(PickerBreakLoopToken);
        expect(escaped.breakValue).toBe("outer value");
    });

    test("the end of an autoskipping list is announced", async () => {
        const picker = new ProbePicker(items(2), {autoskip: true, startingPosition: 1},
            {announced: [null, null, null], blocking: []});

        await picker.drive();

        expect(hoisted.sounds).toContain(Sound.EndContent);
    });
});
