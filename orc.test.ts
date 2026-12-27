import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = await vi.hoisted(async () => {
    const {FakeKeys} = await import("./fakeKeys");
    const keys = new FakeKeys();
    const globals = globalThis as Record<string, unknown>;
    const hadVoxmate = Object.prototype.hasOwnProperty.call(globals, "voxmate");
    const previousVoxmate = globals["voxmate"];
    const grounded: number[] = [];
    const telemetryError = vi.fn();
    const voxmate = {
        environment: {
            info() {
                return {device: {platform: "simulator"}};
            }
        },
        system: {
            telemetry: {
                error: telemetryError
            }
        },
        input: {
            ...keys.calls,
            setVoiceInputMode() {
            }
        },
        task: {
            async isolate(fn: (scopeId: number) => Promise<void>) {
                await fn(7);
            },
            async ground(scopeId: number) {
                grounded.push(scopeId);
            },
            hold() {
                return () => {
                };
            }
        }
    };
    globals["voxmate"] = voxmate;
    return {
        keys,
        grounded,
        telemetryError,
        restoreGlobal: () => {
            if (hadVoxmate)
                globals["voxmate"] = previousVoxmate;
            else
                delete globals["voxmate"];
        }
    };
});

import type {UserInput} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, CascadeEnd, IntrinsicError, isAiRefused, isMissingPermission, Orchestrator, ThunkActivity} from "./orc";
import {RollActivity} from "./RollActivity";
import {flushMicrotasks} from "./testHelpers";

class KeyReader extends Orchestrator {

    top: Activity | null = null;

    override getTopActivity(): Activity | null {
        return this.top;
    }
}

let reader = new KeyReader();

class DetachedActivity extends ThunkActivity {

    constructor(private readonly contextActivity: Activity | null = null) {
        super(async () => undefined);
    }

    private context: any = null;

    input(ui: UserInput) {
        reader.top = this;
        hoisted.keys.add(ui);
        reader.readNewKeys();
    }

    private readonly stubOrchestrator = {
        readOn: () => {
            reader.top ??= this.contextActivity ?? this;
            reader.readOn();
        },
        read: (ui: UserInput) => reader.read(ui),
        putBack: (ui: UserInput) => reader.putBack(ui),
        handOn: (ui: UserInput) => reader.handOn(ui),
        skipWith: (ui: UserInput) => reader.skipWith(ui),
        takeWhatSkips: () => reader.takeWhatSkips(),
        getContext: () => this.context ?? {activity: this.contextActivity ?? this},
        wrap: async (context: any, fn: () => Promise<any>) => {
            const previous = this.context;
            this.context = context;
            try {
                return await fn();
            } finally {
                this.context = previous;
            }
        },
        isAttached: () => false,
    };

    override get orchestrator(): Orchestrator {
        return this.stubOrchestrator as unknown as Orchestrator;
    }
}

function isolatedActivity(contextActivity: Activity | null = null): DetachedActivity {
    return new DetachedActivity(contextActivity);
}

function haltSentinelOf(activity: Activity, value?: any): any {
    try {
        activity.halt(value);
    } catch (e) {
        return e;
    }
    return null;
}

function pendingVoxmatePromise<T>() {
    const promise = new ControllablePromise<T>();
    return Object.assign(promise, {cancel: () => undefined});
}

function track<T>(promise: Promise<T>): { value?: T; reason?: unknown; done: boolean } {
    const state: { value?: T; reason?: unknown; done: boolean } = {done: false};
    promise.then(v => {
        state.value = v;
        state.done = true;
    }, r => {
        state.reason = r;
        state.done = true;
    });
    return state;
}

function gesture(sequence: number): any {
    return {sequence: sequence, isInterrupt: false, kind: "gesture", origin: Date.now()};
}

function letter(sequence: number): any {
    return {...gesture(sequence), kind: "keyPress", char: "a", keyKind: 0};
}

function linkOf(activity: Activity, stack: Activity[] = []) {
    return {previous: null, activity: activity, stack: stack};
}

function orchestratorOver(activity: Activity, stack: Activity[] = []): Orchestrator {
    const orc = new Orchestrator();
    (orc as any).chain = linkOf(activity, stack);
    return orc;
}

beforeEach(() => {
    hoisted.grounded.length = 0;
    hoisted.telemetryError.mockClear();
    hoisted.keys.reset();
    reader = new KeyReader();
});

afterEach(() => {
    expect(hoisted.telemetryError).not.toHaveBeenCalled();
});

afterAll(() => {
    hoisted.restoreGlobal();
});

describe("isMissingPermission", () => {

    test("reads the permission out of the code the engine rejects with", () => {
        expect(isMissingPermission(new IntrinsicError("missing-permission-location"))).toBe("location");
        expect(isMissingPermission(new IntrinsicError("missing-permission-microphone"))).toBe("microphone");
    });

    test("is null for any other intrinsic failure", () => {
        expect(isMissingPermission(new IntrinsicError("system error"))).toBeNull();
        expect(isMissingPermission(new IntrinsicError(""))).toBeNull();
        expect(isMissingPermission(new IntrinsicError("permission-missing-location"))).toBeNull();
    });
});

describe("halt sealing", () => {

    test("seals the activity the moment it halts, not when the sentinel finishes unwinding", () => {
        const activity = isolatedActivity();

        haltSentinelOf(activity);

        expect(activity.isActive).toBe(false);
        expect(activity.ended).toBe(true);
        expect(activity.outcome).toEqual({kind: "cancelled", by: "halt", value: undefined});
    });

    test("closes the input channel in the same step that seals the outcome", () => {
        const activity = isolatedActivity();

        haltSentinelOf(activity);

        expect(activity.ended).toBe(true);
        expect(activity._keys.wants([gesture(1)])).toBeNull();
    });

    test("unwraps a promise that lands while the halt is still unwinding", async () => {
        const activity = isolatedActivity();
        const pending = pendingVoxmatePromise<string>();

        const wrapped = activity.wrap(pending);
        await flushMicrotasks();

        haltSentinelOf(activity);
        pending.resolve("late");

        const settled = await wrapped.then(
            () => "resolved into the sealed activity",
            e => activity.isFlowControl(e) ? "unwrapped" : "other");

        expect(settled).toBe("unwrapped");
    });

    test("keeps carrying the halt value when the unwind halts again", () => {
        const activity = isolatedActivity();

        haltSentinelOf(activity, "halted");
        const again = haltSentinelOf(activity);

        expect(again.value).toBe("halted");
    });
});

describe("halt targeting", () => {

    test("a closing context lane unwinds with the dead activity's halt, leaving the listener running", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = listener.get().then(() => null, (e: any) => e);
        await flushMicrotasks();

        context.end(undefined);
        const thrown = await waiting;

        expect(listener.isFlowControl(thrown)).toBe(true);
        expect(thrown.activity).toBe(context);
        expect(listener.outcome).toEqual({kind: "running"});
        expect(listener.isActive).toBe(true);
    });

    test("its own closing lane still halts the listener", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = listener.get().then(() => null, (e: any) => e);
        await flushMicrotasks();

        listener.end(undefined);
        const thrown = await waiting;

        expect(thrown.activity).toBe(listener);
    });

    test("haltIfEnded unwinds with the dead context activity's halt, not the live listener's", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        context.end(undefined);
        const thrown = await listener.haltIfEnded().then(() => null, (e: any) => e);

        expect(thrown.activity).toBe(context);
        expect(listener.outcome).toEqual({kind: "running"});
    });

    test("a foreign halt sentinel unwinding through an activity does not fail it", () => {
        const stranger = isolatedActivity();
        const activity = isolatedActivity();

        activity.endWithError(haltSentinelOf(stranger));

        expect(activity.outcome).toEqual({kind: "running"});
        expect(activity.isActive).toBe(true);
    });
});

describe("runInIsolation", () => {

    test("rejects with the error the isolated body threw", async () => {
        const activity = isolatedActivity();
        const boom = new Error("boom");

        await expect(activity.runInIsolation(async () => {
            throw boom;
        })).rejects.toBe(boom);

        expect(hoisted.grounded).toEqual([7]);
    });

    test("resolves with the value the isolated body returned", async () => {
        const activity = isolatedActivity();
        await expect(activity.runInIsolation(async () => 42)).resolves.toBe(42);
    });

    test("rejects with the cascade-end sentinel instead of resolving the caller into undefined", async () => {
        const activity = isolatedActivity();

        await expect(activity.runInIsolation(async () => {
            throw CascadeEnd;
        })).rejects.toBe(CascadeEnd);

        expect(hoisted.grounded).toEqual([7]);
    });

    test("rejects with flow control when the activity seals under the isolated body", async () => {
        const activity = isolatedActivity();

        const settled = await activity.runInIsolation(async () => {
            activity.end(undefined);
            return "late";
        }).then(() => "resolved", e => activity.isFlowControl(e) ? "flow-control" : "other");

        expect(settled).toBe("flow-control");
        expect(hoisted.grounded).toEqual([7]);
    });
});

describe("dual-lane input leases", () => {

    test("a subordinate get() does not swallow the queued input of the lane it loses", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const forContext = letter(1);
        const forListener = letter(2);
        context.input(forContext);
        listener.input(forListener);

        const delivered = await listener.get();
        const loser = delivered === forListener ? context : listener;
        const stranded = delivered === forListener ? forContext : forListener;

        const survivor = track(loser.get());
        await flushMicrotasks();

        expect(survivor.done).toBe(true);
        expect(survivor.value).toBe(stranded);
    });

    test("a subordinate get() does not swallow a live input landing on the lane it loses", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = listener.get();
        await flushMicrotasks();

        const forContext = gesture(1);
        const forListener = gesture(2);
        context.input(forContext);
        listener.input(forListener);

        const delivered = await waiting;
        const loser = delivered === forListener ? context : listener;
        const stranded = delivered === forListener ? forContext : forListener;

        const survivor = track(loser.get());
        await flushMicrotasks();

        expect(survivor.done).toBe(true);
        expect(survivor.value).toBe(stranded);
    });

    test("the context's in-flight get() waits behind the subordinate's claim", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const contextWaiting = track(context.get());
        await flushMicrotasks();

        const listenerWaiting = track(listener.get());
        await flushMicrotasks();

        const ui = gesture(1);
        context.input(ui);
        await flushMicrotasks();

        expect(listenerWaiting.value).toBe(ui);
        expect(contextWaiting.done).toBe(false);
    });

    test("the context's get() is served again once the subordinate lease closes", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const contextWaiting = track(context.get());
        await flushMicrotasks();

        const listenerWaiting = track(listener.get());
        await flushMicrotasks();

        context.input(gesture(1));
        await flushMicrotasks();
        expect(listenerWaiting.done).toBe(true);

        const later = gesture(2);
        context.input(later);
        await flushMicrotasks();

        expect(contextWaiting.value).toBe(later);
    });

    test("the context lane serves its next input cleanly once a dual-lane get resolves", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = track(listener.get());
        await flushMicrotasks();

        context.input(gesture(1));
        listener.input(gesture(2));
        await flushMicrotasks();

        const stranger = gesture(3);
        context.input(stranger);

        await flushMicrotasks();
        expect(waiting.done).toBe(true);

        const served = track(context.get());
        await flushMicrotasks();
        expect(served.value).toBe(stranger);
    });
});

describe("getWithTimeout deadline arbitration", () => {

    beforeEach(() => vi.useFakeTimers());

    test("single-lane: an input landing in the same drain as the timeout is returned, not lost", async () => {
        const a = isolatedActivity();

        const waiting = track(a.getWithTimeout(1000));
        await flushMicrotasks();

        vi.advanceTimersByTime(1000);
        const ui = gesture(1);
        a.input(ui);

        await flushMicrotasks();
        expect(waiting.value).toBe(ui);
    });

    test("dual-lane: the same interleaving is returned too", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = track(listener.getWithTimeout(1000));
        await flushMicrotasks();

        vi.advanceTimersByTime(1000);
        const ui = gesture(1);
        listener.input(ui);

        await flushMicrotasks();
        expect(waiting.value).toBe(ui);
    });

    test("dual-lane: an input delivered many microtasks after the deadline is still returned", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = track(listener.getWithTimeout(1000));
        await flushMicrotasks();

        vi.advanceTimersByTime(1000);
        await Promise.resolve();
        await Promise.resolve();
        const ui = gesture(1);
        listener.input(ui);

        await flushMicrotasks();
        expect(waiting.value).toBe(ui);
    });

    test("expired leases do not pile up on the channel", async () => {
        const a = isolatedActivity();

        for (let i = 0; i < 5; ++i) {
            const waiting = track(a.getWithTimeout(1000));
            vi.advanceTimersByTime(1000);
            await flushMicrotasks();
            expect(waiting.value).toBeNull();
        }

        const waiting = track(a.get());
        await flushMicrotasks();
        const ui = gesture(9);
        a.input(ui);
        await flushMicrotasks();

        expect(waiting.value).toBe(ui);
    });

    test("an input arriving after the deadline but before teardown is left on the channel", async () => {
        const a = isolatedActivity();

        const waiting = track(a.getWithTimeout(1000));
        await flushMicrotasks();

        vi.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(waiting.value).toBeNull();

        const ui = gesture(1);
        a.input(ui);

        const next = track(a.get());
        await flushMicrotasks();
        expect(next.value).toBe(ui);
    });

    test("an input arriving before the deadline resolves immediately and cancels the deadline timer", async () => {
        const a = isolatedActivity();

        const waiting = track(a.getWithTimeout(1000));
        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(1);

        const ui = gesture(1);
        a.input(ui);
        await flushMicrotasks();

        expect(waiting.value).toBe(ui);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("ending the activity while awaiting getWithTimeout cancels the deadline timer", async () => {
        const a = isolatedActivity();

        const waiting = track(a.getWithTimeout(1000));
        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(1);

        a.end(undefined);
        await flushMicrotasks();

        expect(a.isFlowControl(waiting.reason)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("delay inside a live say-group", () => {

    beforeEach(() => vi.useFakeTimers());

    test("an input during the delay barges the group and is carried by the barge", async () => {
        const a = isolatedActivity();
        const ui = gesture(1);

        const barged = track(a.asSayGroup(async () => {
            await a.delay(1000);
        }, false));

        await flushMicrotasks();
        a.input(ui);
        await flushMicrotasks(60);

        expect(barged.value).toBe(ui);

        const next = track(a.get());
        await flushMicrotasks();
        expect(next.done).toBe(false);
    });

    test("a carried interrupt barges the group once and is not replayed afterwards", async () => {
        const a = isolatedActivity();
        const ui = gesture(1);
        a.input(ui);
        a.setInterrupt(ui);

        const barged = track(a.asSayGroup(async () => {
            await a.delay(1000);
        }, false));

        await flushMicrotasks(60);
        expect(barged.value).toBe(ui);

        const next = track(a.get());
        await flushMicrotasks();
        expect(next.done).toBe(false);
    });

    test("an uneventful delay ends on the deadline and leaves the channel clean", async () => {
        const a = isolatedActivity();

        const done = track(a.asSayGroup(async () => {
            await a.delay(1000);
        }, false));

        await flushMicrotasks();
        vi.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(done.done).toBe(true);
        expect(done.value).toBeNull();

        const ui = gesture(1);
        const next = track(a.get());
        await flushMicrotasks();
        a.input(ui);
        await flushMicrotasks();
        expect(next.value).toBe(ui);
    });

    test("ending the activity during a say-group delay cancels the deadline timer", async () => {
        const a = isolatedActivity();

        const pending = track(a.asSayGroup(async () => {
            await a.delay(1000);
        }, false));

        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(1);

        a.end(undefined);
        await flushMicrotasks();

        expect(a.isFlowControl(pending.reason)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("withTimeout and resolveOrTimeout timer cleanup", () => {

    beforeEach(() => vi.useFakeTimers());

    test("withTimeout cancels its deadline timer when an input promise wins", async () => {
        const a = isolatedActivity();
        const work = new ControllablePromise<string>();

        const raced = track(a.withTimeout("timed-out", 1000, work));
        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(1);

        work.resolve("ok");
        await flushMicrotasks();

        expect(raced.value).toBe("ok");
        expect(vi.getTimerCount()).toBe(0);
    });

    test("resolveOrTimeout cancels its deadline timer when the promise resolves before timeout", async () => {
        const a = isolatedActivity();
        const work = new ControllablePromise<string>();

        const raced = track(a.resolveOrTimeout(1000, work));
        await flushMicrotasks();
        expect(vi.getTimerCount()).toBe(1);

        work.resolve("ok");
        await flushMicrotasks();

        expect(raced.value).toBe("ok");
        expect(vi.getTimerCount()).toBe(0);
    });

    test("ending a subordinate activity cancels its own timers even while its context stays alive", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        listener.setTimeout(() => undefined, 5000);
        expect(vi.getTimerCount()).toBe(1);

        listener.end(undefined);
        await flushMicrotasks();

        expect(context.isActive).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("findLink", () => {

    test("answers about the link that actually holds the activity", () => {
        const managing = isolatedActivity();
        const top = isolatedActivity();
        const orc = orchestratorOver(managing, [top]);

        expect(orc.getManagingActivity(top)).toBe(managing);
        expect(orc.getTopActivity(top)).toBe(top);
    });

    test("reports absence instead of answering about the wrong link", () => {
        const managing = isolatedActivity();
        const top = isolatedActivity();
        const stranger = isolatedActivity();
        const orc = orchestratorOver(managing, [top]);

        expect(orc.getManagingActivity(stranger)).toBeNull();
        expect(orc.getTopActivity(stranger)).toBeNull();
    });

    test("still answers about the whole chain when no reference is given", () => {
        const managing = isolatedActivity();
        const top = isolatedActivity();
        const orc = orchestratorOver(managing, [top]);

        expect(orc.getManagingActivity()).toBe(managing);
        expect(orc.getTopActivity()).toBe(top);
    });
});

describe("cascade teardown", () => {

    function attachedActivityClass(orc: Orchestrator) {
        abstract class AttachedActivity<T = any> extends Activity<T> {
            override get orchestrator(): Orchestrator {
                return orc;
            }
        }

        return AttachedActivity;
    }

    test("a parent halted by its child does not run past the exec that halted it", async () => {
        const orc = new Orchestrator();
        (orc as any).zones.start();

        const Attached = attachedActivityClass(orc);
        const trace: string[] = [];

        class Child extends Attached {
            constructor(private readonly parent: Activity) {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                this.parent.halt();
            }
        }

        class Parent extends Attached {
            constructor() {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                await this.exec(new Child(this));
                trace.push("ran past exec");
            }
        }

        try {
            await orc.exec(new Parent(), true);
            await flushMicrotasks();
            await flushMicrotasks();
        } finally {
            (orc as any).zones.stop();
        }

        expect(trace).toEqual([]);
    });

    test("a halt from a grandchild unwinds every stack above it and delivers its value", async () => {
        const orc = new Orchestrator();
        (orc as any).zones.start();

        const Attached = attachedActivityClass(orc);
        const trace: string[] = [];
        let mid: Activity | null = null;
        let leaf: Activity | null = null;

        class Leaf extends Attached {
            constructor(private readonly root: Activity) {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                this.root.halt("halted");
            }
        }

        class Mid extends Attached {
            constructor(private readonly root: Activity) {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                leaf = new Leaf(this.root);
                await this.exec(leaf);
                trace.push("mid ran past exec");
            }
        }

        class Root extends Attached {
            constructor() {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                mid = new Mid(this);
                await this.exec(mid);
                trace.push("root ran past exec");
            }
        }

        const root = new Root();
        let returned: any;

        try {
            returned = await orc.exec(root, true);
            await flushMicrotasks();
            await flushMicrotasks();
        } finally {
            (orc as any).zones.stop();
        }

        expect(trace).toEqual([]);
        expect(returned).toEqual("halted");
        expect(root.outcome).toEqual({kind: "cancelled", by: "halt", value: "halted"});
        expect(mid!.outcome).toEqual({kind: "cancelled", by: "cascade"});
        expect(leaf!.outcome).toEqual({kind: "cancelled", by: "cascade"});
    });

    test("a halt whose sentinel comes home off-stack still tears down the activities above", () => {
        const orc = new Orchestrator();
        const Attached = attachedActivityClass(orc);

        class Node extends Attached {
            protected async run(): Promise<void> {
            }
        }

        const root = new Node();
        const child = new Node();
        (orc as any).chain = linkOf(root, [child]);

        const sentinel = haltSentinelOf(root, "v");
        root.endWithError(sentinel);

        expect(root.outcome).toEqual({kind: "cancelled", by: "halt", value: "v"});
        expect(child.outcome).toEqual({kind: "cancelled", by: "cascade"});
    });

    test("a child torn down by its parent's halt is cancelled, not returned", async () => {
        const orc = new Orchestrator();
        (orc as any).zones.start();

        const Attached = attachedActivityClass(orc);

        let child: Activity | null = null;

        class Child extends Attached {
            constructor(private readonly parent: Activity) {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                this.parent.halt();
            }
        }

        class Parent extends Attached {
            constructor() {
                super({isSubordinate: true, freezeQuietly: true});
            }

            protected async run(): Promise<void> {
                child = new Child(this);
                await this.exec(child);
            }
        }

        const parent = new Parent();

        try {
            await orc.exec(parent, true);
        } finally {
            (orc as any).zones.stop();
        }

        expect(parent.outcome).toEqual({kind: "cancelled", by: "halt", value: undefined});
        expect(child!.outcome).toEqual({kind: "cancelled", by: "cascade"});
        expect(child!.isActive).toBe(false);
    });
});

describe("RollActivity.goto", () => {

    const system = (globalThis as any).voxmate.system;
    const realGoto = system.goto;
    const orc = new Orchestrator();

    class ProbeRollActivity extends RollActivity {
        protected async run(): Promise<void> {
        }

        override get orchestrator(): Orchestrator {
            return orc;
        }

        async launch(ident: string): Promise<any> {
            return await this.goto(ident);
        }

        override async wrap<T>(promise: Promise<T>): Promise<T> {
            return await promise;
        }
    }

    afterEach(() => {
        system.goto = realGoto;
    });

    test("returns undefined cleanly when consent is denied instead of crashing the caller", async () => {
        system.goto = vi.fn().mockRejectedValue(new IntrinsicError("CONSENT_DENIED"));
        await expect(new ProbeRollActivity().launch("github.com/voxmate/voxlets/radio")).resolves.toBeUndefined();
    });
});

test("only an AI question that was refused is one whose message the user may hear", () => {
    const named = (name: string, more = {}) => Object.assign(new Error("You are out of credits."), {name, code: "credits", ...more});
    expect(isAiRefused(named("AiRefusedError"))).toBe(true);
    for (const other of [named("Error"), named("PermissionDeniedError"), new Error("credits"), {name: "AiRefusedError"}, "credits", null, undefined])
        expect(isAiRefused(other)).toBe(false);
});
