import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from "vitest";

type SocketCallback = (info: any, evt: any) => void | Promise<void>;

interface OpenedSocket {
    id: string;
    url: string;
    protocols: string[];
    headers: Record<string, string>;
    sent: string[];
    closed: boolean;
    callback: SocketCallback;
}

const hoisted = vi.hoisted(() => {
    const globals = globalThis as Record<string, unknown>;
    const hadVoxmate = Object.prototype.hasOwnProperty.call(globals, "voxmate");
    const previousVoxmate = globals["voxmate"];
    let nextSocketId = 1;
    const sockets: OpenedSocket[] = [];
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
        audio: {
            sound: vi.fn(),
            playSound: vi.fn(),
            stopSound: vi.fn(),
            say: vi.fn(() => Object.assign(Promise.resolve({interrupted: false, interruptionInput: null}), {
                cancel: () => undefined,
            })),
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
        sockets: {
            openSocket(url: string, protocols: string[], headers: Record<string, string>, callback: SocketCallback) {
                const record: OpenedSocket = {
                    id: `sock-${nextSocketId++}`,
                    url,
                    protocols,
                    headers: {...headers},
                    sent: [],
                    closed: false,
                    callback,
                };
                sockets.push(record);
                return record.id;
            },
            sendData(socketId: string, text: string) {
                const sock = sockets.find(s => s.id === socketId);
                if (sock)
                    sock.sent.push(text);
            },
            closeSocket(socketId: string) {
                const sock = sockets.find(s => s.id === socketId);
                if (sock)
                    sock.closed = true;
            },
        },
    };
    globals["voxmate"] = voxmate;
    return {
        voxmate,
        sockets,
        reset: () => {
            nextSocketId = 1;
            sockets.length = 0;
            voxmate.system.telemetry.error.mockClear();
        },
        restoreGlobal: () => {
            if (hadVoxmate)
                globals["voxmate"] = previousVoxmate;
            else
                delete globals["voxmate"];
        },
    };
});

import {SocketEventKind, SocketState} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, Orchestrator} from "./orc";
import {TaskQueue} from "./RichActivity";
import {RPCConnectionLost, RPCSocketActivity, RPCSocketOptions} from "./RPCSocketActivity";
import {flushMicrotasks} from "./testHelpers";

function attachStubOrchestrator(activity: Activity): void {
    let context: any = null;
    const stub = {
        environment: {device: {platform: "simulator"}, features: []},
        getContext: () => context ?? {activity},
        wrap: async (next: any, fn: () => Promise<any>) => {
            const prev = context;
            context = next;
            try {
                return await fn();
            } finally {
                context = prev;
            }
        },
        isAttached: () => false,
        getActivitiesAbove: () => [],
        exec: async (child: Activity) => {
            attachStubOrchestrator(child);
            await (child as any).init();
            return await (child as any).run();
        },
    };
    Object.defineProperty(activity, "orchestrator", {
        get: () => stub as unknown as Orchestrator,
        configurable: true,
    });
}

async function emitOpenAndInit(sock: OpenedSocket, connectionId = "conn-1"): Promise<void> {
    await sock.callback(
        {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
        {kind: SocketEventKind.Open, sequence: 1}
    );
    await flushMicrotasks();
    await sock.callback(
        {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
        {kind: SocketEventKind.TextMessage, sequence: 2, text: JSON.stringify({protocol: "init", connectionId})}
    );
    await flushMicrotasks();
}

class ProbeSocketActivity extends RPCSocketActivity<any> {
    readonly ready = new ControllablePromise<void>();
    readonly finish = new ControllablePromise<any>();

    constructor(url: string, service: string, roomId: string, options?: RPCSocketOptions) {
        super(url, service, roomId, options);
    }

    async runConnected(): Promise<any> {
        this.ready.resolve();
        return await this.finish;
    }

    callRpc<T = any>(method: string, data?: any): Promise<T> {
        return this.rpc.call<T>(method, data);
    }

    get faulted() {
        return this.rpc.faulted;
    }
}

let activeActivity: RPCSocketActivity<any> | null = null;
let activeRun: Promise<any> | null = null;

function startActivity<T>(activity: RPCSocketActivity<T>): Promise<T> {
    attachStubOrchestrator(activity);
    activeActivity = activity;
    activeRun = (async () => {
        try {
            await (activity as any).init();
            return await (activity as any).run();
        } finally {
            if (!activity.ended)
                activity.end(undefined);
        }
    })();
    return activeRun;
}

beforeEach(() => {
    hoisted.reset();
    activeActivity = null;
    activeRun = null;
});

afterEach(async () => {
    if (activeActivity && !activeActivity.ended)
        activeActivity.end(undefined);
    if (activeRun) {
        try {
            await activeRun;
        } catch {
            // Expected rejections already asserted by the test.
        }
    }
    activeActivity = null;
    activeRun = null;
    expect(hoisted.voxmate.system.telemetry.error).not.toHaveBeenCalled();
});

afterAll(() => {
    hoisted.restoreGlobal();
});

describe("RpcConnection lifecycle", () => {
    test("does not open a 5-minute upgrade socket while idle (hibernation-safe)", async () => {
        vi.useFakeTimers();

        const activity = new ProbeSocketActivity(
            "wss://platform.voxmate.com/b/chat@main/ws/chat/chatroom",
            "chat",
            "chatroom"
        );
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        expect(hoisted.sockets).toHaveLength(1);
        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        await activity.ready;

        // Advance past 3x the legacy 5-minute upgrade interval (15 minutes total).
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
        await flushMicrotasks();

        // Only the original socket was ever opened and it remains open.
        expect(hoisted.sockets).toHaveLength(1);
        expect(sock.closed).toBe(false);

        // RPCs still work over the original socket after 15 minutes.
        const callPromise = activity.callRpc<{ok: boolean}>("ping", {n: 7});
        await flushMicrotasks();
        const outbound = JSON.parse(sock.sent[sock.sent.length - 1]);
        expect(outbound.protocol).toBe("rpc");
        expect(outbound.method).toBe("ping");

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 3,
                text: JSON.stringify({protocol: "response", requestId: outbound.requestId, data: {ok: true}}),
            }
        );
        expect(await callPromise).toEqual({ok: true});

        activity.finish.resolve("done");
        expect(await runPromise).toBe("done");
        expect(sock.closed).toBe(true);
    });

    test("rejects in-flight RPC calls with RPCConnectionLost and reports fault on server disconnect", async () => {
        const activity = new ProbeSocketActivity(
            "wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r1",
            "tictactoe",
            "r1"
        );
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        await activity.ready;

        const inFlight = activity.callRpc("neverAnswered");
        await flushMicrotasks();

        await sock.callback(
            {state: SocketState.Closing, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Closing, sequence: 3}
        );

        await expect(inFlight).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(await activity.faulted).toEqual({
            kind: "closed",
            detail: "Server closed the connection",
        });

        activity.finish.resolve("ended");
        await runPromise;
    });

    test("reports error fault and wakes in-flight RPC calls on socket error", async () => {
        const activity = new ProbeSocketActivity(
            "wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r2",
            "tictactoe",
            "r2"
        );
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        await activity.ready;

        const inFlight = activity.callRpc("boom");
        await flushMicrotasks();

        await sock.callback(
            {state: SocketState.Closing, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Error, sequence: 3, error: "network reset"}
        );

        await expect(inFlight).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(await activity.faulted).toEqual({
            kind: "error",
            detail: "network reset",
        });

        activity.finish.resolve("ended");
        await runPromise;
    });

    test("clears RpcConnection startup timers when closed before the first tick under fake timers", async () => {
        vi.useFakeTimers();

        const activity = new ProbeSocketActivity(
            "wss://platform.voxmate.com/b/chat@main/ws/chat/fast-close",
            "chat",
            "fast-close"
        );
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        await activity.ready;

        activity.finish.resolve("done");
        expect(await runPromise).toBe("done");
        await flushMicrotasks();

        expect(sock.closed).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("stopping a TaskQueue cancels its startup timer even while the owning activity stays active", () => {
        vi.useFakeTimers();

        const owner = new class extends Activity {
            protected async run() {
            }
        }();
        attachStubOrchestrator(owner);

        const queue = new TaskQueue<number>(owner, () => undefined);
        queue.start();
        expect(vi.getTimerCount()).toBe(1);

        queue.stop();
        expect(owner.isActive).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("RPCSocketActivity headers and subclass hooks", () => {
    test("omits legacy Voxmate-User-Id header on platform.voxmate.com and passes matchTicket", async () => {
        const activity = new ProbeSocketActivity(
            "wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r1",
            "tictactoe",
            "r1",
            {matchTicket: "eyJ.signed.ticket", headers: {"X-Custom": "1"}}
        );
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        expect(sock.url).toBe("wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r1");
        expect(sock.headers["Service"]).toBe("tictactoe");
        expect(sock.headers["Service-Room-Id"]).toBe("r1");
        expect(sock.headers["X-Match-Ticket"]).toBe("eyJ.signed.ticket");
        expect(sock.headers["X-Custom"]).toBe("1");
        expect(sock.headers["Voxmate-User-Id"]).toBeUndefined();

        await emitOpenAndInit(sock);
        await activity.ready;
        activity.finish.resolve("ok");
        await runPromise;
    });

    test("retains legacy Voxmate-User-Id header on non-platform hosts for backward compatibility", async () => {
        const activity = new ProbeSocketActivity("ws://mock/platform.voxmate.com", "tictactoe", "r1");
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        expect(sock.headers["Voxmate-User-Id"]).toBe("***");
        expect(sock.headers["Service"]).toBe("tictactoe");
        expect(sock.headers["Service-Room-Id"]).toBe("r1");

        await emitOpenAndInit(sock);
        await activity.ready;
        activity.finish.resolve("ok");
        await runPromise;
    });

    test("honors subclass overrides of getServerUrl, getService, getRoomId, and getExtraHeaders", async () => {
        class CustomHooksActivity extends RPCSocketActivity<string> {
            readonly ready = new ControllablePromise<void>();
            readonly finish = new ControllablePromise<string>();

            constructor() {
                super("wss://ignored.example/old", "old-svc", "old-room");
            }

            protected override getServerUrl(): string {
                return "wss://platform.voxmate.com/b/fourcolors@main/ws/fourcolors/room-7";
            }

            protected override getService(): string {
                return "fourcolors";
            }

            protected override getRoomId(): string {
                return "room-7";
            }

            protected override getExtraHeaders(): { [header: string]: string } {
                return {"X-Match-Ticket": "hook-ticket", "X-Client": "orc"};
            }

            async runConnected(): Promise<string> {
                this.ready.resolve();
                return await this.finish;
            }
        }

        const activity = new CustomHooksActivity();
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        expect(sock.url).toBe("wss://platform.voxmate.com/b/fourcolors@main/ws/fourcolors/room-7");
        expect(sock.headers).toEqual({
            "Service": "fourcolors",
            "Service-Room-Id": "room-7",
            "X-Match-Ticket": "hook-ticket",
            "X-Client": "orc",
        });

        await emitOpenAndInit(sock);
        await activity.ready;
        activity.finish.resolve("done");
        expect(await runPromise).toBe("done");
    });
});
