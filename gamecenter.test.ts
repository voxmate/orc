import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    const globals = globalThis as Record<string, unknown>;
    const hadVoxmate = Object.prototype.hasOwnProperty.call(globals, "voxmate");
    const previousVoxmate = globals["voxmate"];
    const voxmate = {
        environment: {
            info: () => ({device: {platform: "simulator"}, features: []}),
        },
        system: {
            telemetry: {
                error: vi.fn(),
            },
        },
        input: {
            setVoiceInputMode: vi.fn(),
        },
        task: {
            async isolate(fn: (scopeId: number) => Promise<void>) {
                await fn(1);
            },
            async ground() {
            },
            hold() {
                return () => undefined;
            },
        },
    };
    globals["voxmate"] = voxmate;
    return {
        voxmate,
        restoreGlobal: () => {
            if (hadVoxmate)
                globals["voxmate"] = previousVoxmate;
            else
                delete globals["voxmate"];
        },
    };
});

import {Activity, Orchestrator} from "./orc";
import {
    GameCenterServiceLauncher,
    IGameCenterPlayLaunch,
    IGameCenterServiceLaunch,
    IGameCenterServiceResult,
} from "./gamecenter";

beforeEach(() => {
    hoisted.voxmate.system.telemetry.error.mockClear();
});

afterEach(() => {
    expect(hoisted.voxmate.system.telemetry.error).not.toHaveBeenCalled();
});

afterAll(() => {
    hoisted.restoreGlobal();
});

function stubOrchestrator(): Orchestrator {
    return {
        start: async (activity: Activity) => await (activity as any).run(),
    } as unknown as Orchestrator;
}

function returningActivity<T>(value: T): Activity<T> {
    return new class extends Activity<T> {
        protected async run(): Promise<T> {
            return value;
        }
    };
}

describe("GameCenterServiceLauncher", () => {
    test("passes extended open-matchmaking play launch fields to launchPlayActivity", async () => {
        const launch: IGameCenterServiceLaunch = {
            action: "play",
            server: "wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r-42",
            roomId: "r-42",
            partyId: "party-7",
            matchTicket: "eyJ.match.ticket",
            resultToken: "hmac-res-tok",
            players: {
                "u1": {nick: "Alice"},
                "u2": {nick: "Bob"},
            },
            parameters: {pace: "fast"},
        };

        let received: {
            server: string;
            service: string;
            roomId: string;
            launch: IGameCenterPlayLaunch;
        } | null = null;

        const launcher = new class extends GameCenterServiceLauncher<{moves: number}> {
            async launchPlayActivity(
                server: string,
                service: string,
                roomId: string,
                playLaunch: IGameCenterPlayLaunch
            ): Promise<Activity | null> {
                received = {server, service, roomId, launch: playLaunch};
                return returningActivity("played");
            }

            async launchResultActivity(): Promise<Activity | null> {
                return null;
            }
        }("tictactoe", launch, stubOrchestrator());

        expect(await launcher.run()).toBe("played");
        expect(received).toEqual({
            server: launch.server,
            service: "tictactoe",
            roomId: "r-42",
            launch,
        });
    });

    test("supports legacy 3-argument launchPlayActivity subclasses", async () => {
        const launch: IGameCenterServiceLaunch = {
            action: "play",
            server: "ws://mock/live",
            roomId: "r-1",
        };

        const launcher = new class extends GameCenterServiceLauncher<{moves: number}> {
            async launchPlayActivity(server: string, service: string, roomId: string): Promise<Activity | null> {
                return returningActivity(`${service}@${server}#${roomId}`);
            }

            async launchResultActivity(): Promise<Activity | null> {
                return null;
            }
        }("fourcolors", launch, stubOrchestrator());

        expect(await launcher.run()).toBe("fourcolors@ws://mock/live#r-1");
    });

    test("dispatches result, help, setup, and check-setup actions", async () => {
        const resultPayload: IGameCenterServiceResult<{moves: number}> = {
            ident: "github.com/voxmate/voxlets/tictactoe",
            created: 1700000000,
            winner: true,
            players: {"u1": "Alice", "u2": "Bob"},
            result: {moves: 5},
            status: "finished",
        };

        class TestLauncher extends GameCenterServiceLauncher<{moves: number}> {
            async launchPlayActivity(): Promise<Activity | null> {
                return null;
            }

            async launchResultActivity(result: IGameCenterServiceResult<{moves: number}>): Promise<Activity | null> {
                return returningActivity(`won:${result.result?.moves}`);
            }
        }

        expect(await new TestLauncher("tictactoe", {action: "result", result: resultPayload}, stubOrchestrator()).run())
            .toBe("won:5");
        expect(await new TestLauncher("tictactoe", {action: "help"}, stubOrchestrator()).run()).toBe(true);
        expect(await new TestLauncher("tictactoe", {action: "setup"}, stubOrchestrator()).run()).toBe(true);
        expect(await new TestLauncher("tictactoe", {action: "check-setup"}, stubOrchestrator()).run()).toBe(true);
    });
});
