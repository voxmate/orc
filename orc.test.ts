import {beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const grounded: number[] = [];
    const voxmate = {
        environment: {
            info() {
                return {device: {platform: "simulator"}};
            }
        },
        system: {
            telemetry: {
                error() {
                }
            }
        },
        input: {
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
    (globalThis as Record<string, unknown>)["voxmate"] = voxmate;
    return {grounded};
});

import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, CascadeEnd, IntrinsicError, isMissingPermission, Orchestrator, ThunkActivity} from "./orc";

class DetachedActivity extends ThunkActivity {

    constructor(private readonly contextActivity: Activity | null = null) {
        super(async () => undefined);
    }

    private readonly stubOrchestrator = {
        getContext: () => ({activity: this.contextActivity ?? this}),
        wrap: (_context: any, fn: () => Promise<any>) => fn(),
        isAttached: () => false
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

function tick(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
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
        expect(activity.input({kind: "gesture", origin: Date.now()} as any)).toBe(false);
    });

    test("unwraps a promise that lands while the halt is still unwinding", async () => {
        const activity = isolatedActivity();
        const pending = pendingVoxmatePromise<string>();

        const wrapped = activity.wrap(pending);
        await tick();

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
        await tick();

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
        await tick();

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

describe("dual-lane armInput", () => {

    function gesture(sequence: number): any {
        return {sequence: sequence, isInterrupt: false, kind: "gesture", origin: Date.now()};
    }

    test("a subordinate get() does not swallow the queued input of the lane it loses", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const forContext = gesture(1);
        const forListener = gesture(2);
        context.input(forContext);
        listener.input(forListener);

        const delivered = await listener.get();
        const loser = delivered === forListener ? context : listener;
        const stranded = delivered === forListener ? forContext : forListener;

        const survivor = await Promise.race([loser.get(), tick().then(() => "lost")]);

        expect(survivor).toBe(stranded);
    });

    test("a subordinate get() does not swallow a live input landing on the lane it loses", async () => {
        const context = isolatedActivity();
        const listener = isolatedActivity(context);

        const waiting = listener.get();
        await tick();

        const forContext = gesture(1);
        const forListener = gesture(2);
        context.input(forContext);
        listener.input(forListener);

        const delivered = await waiting;
        const loser = delivered === forListener ? context : listener;
        const stranded = delivered === forListener ? forContext : forListener;

        const survivor = await Promise.race([loser.get(), tick().then(() => "lost")]);

        expect(survivor).toBe(stranded);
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
            await tick();
            await tick();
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
            await tick();
            await tick();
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
