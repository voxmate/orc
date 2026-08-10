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

import {Activity, CascadeEnd, IntrinsicError, isMissingPermission, Orchestrator, ThunkActivity} from "./orc";

class DetachedActivity extends ThunkActivity {
    private readonly stubOrchestrator = {
        getContext() {
            return null;
        },
        wrap(_context: any, fn: () => Promise<any>) {
            return fn();
        },
        isAttached() {
            return false;
        }
    };

    override get orchestrator(): Orchestrator {
        return this.stubOrchestrator as unknown as Orchestrator;
    }
}

function isolatedActivity(): DetachedActivity {
    return new DetachedActivity(async () => undefined);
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
