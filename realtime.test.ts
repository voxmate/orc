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
            voxmate.audio.say.mockClear();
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
import {RPCConnectionLost, RPCSocketActivity, RPCSocketOptions, subscribe} from "./RPCSocketActivity";
import {connectRpc} from "./RpcConnection";
import {ISocketPacketHandler, SocketConnection, SocketError, UnableToConnectSocketError} from "./SocketConnection";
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
            return await Promise.race([
                (activity as any).run(),
                activity.endPromise,
            ]);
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
    vi.useRealTimers();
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

    test("non-blocking @subscribe handler runs synchronously before a back-to-back SocketEventKind.Close frame", async () => {
        vi.useFakeTimers();

        class TerminalUpdateActivity extends RPCSocketActivity<{ ok: boolean; error?: string }> {
            readonly ready = new ControllablePromise<void>();
            readonly finish = new ControllablePromise<{ ok: boolean; error?: string }>();
            readonly receivedUpdates: any[] = [];

            constructor() {
                super(
                    "wss://platform.voxmate.com/b/gamecenter@main/ws/purgatory/p1",
                    "purgatory",
                    "p1"
                );
            }

            private async onUpdate(data: any) {
                this.receivedUpdates.push(data);
                this.end({ok: false, error: "Leaving the party"});
            }

            async runConnected(): Promise<{ ok: boolean; error?: string }> {
                this.ready.resolve();
                return await this.finish;
            }
        }
        // Apply the @subscribe("update", false) decorator directly (tsconfig excludes *.test.ts from experimentalDecorators).
        subscribe("update", false)(TerminalUpdateActivity.prototype, "onUpdate");

        const activity = new TerminalUpdateActivity();
        const runPromise = startActivity(activity);
        await flushMicrotasks();

        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        await activity.ready;

        // Deliver terminal update immediately followed by Close with zero timer advance.
        const payload = {partyId: "p1", status: "waiting", me: {member: false}};
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 3,
                text: JSON.stringify({protocol: "event", channel: "update", data: payload}),
            }
        );
        await sock.callback(
            {state: SocketState.Closed, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Close, sequence: 4}
        );

        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(10);
        await flushMicrotasks();

        expect(activity.receivedUpdates).toEqual([payload]);
        expect(await runPromise).toEqual({ok: false, error: "Leaving the party"});
        expect(hoisted.voxmate.audio.say).not.toHaveBeenCalledWith(
            "Server closed the connection",
            expect.anything()
        );
        expect(hoisted.voxmate.audio.say).not.toHaveBeenCalled();
        expect(sock.closed).toBe(true);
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

function createStubOwner(): Activity {
    const owner = new class extends Activity {
        protected async run() {
        }
    }();
    attachStubOrchestrator(owner);
    return owner;
}

function createPacketHandler() {
    return {
        messages: [] as string[],
        errors: [] as string[],
        losses: 0,
        onSocketMessage(message: string) {
            this.messages.push(message);
        },
        onSocketError(error: string) {
            this.errors.push(error);
        },
        onSocketConnectionLoss() {
            this.losses++;
        },
    };
}

describe("SocketConnection state machine", () => {
    test("close() during Connecting settles openedSuccessfully() immediately and ignores late Open", async () => {
        const owner = createStubOwner();
        const handler = createPacketHandler();
        const conn = new SocketConnection(owner, {url: "wss://example.test/ws", headers: {}}, handler);
        const sock = hoisted.sockets[0];

        expect(conn.state).toBe(SocketState.Connecting);
        expect(conn.isSocketActive).toBe(true);
        expect(conn.isOpen).toBe(false);

        const openedPromise = conn.openedSuccessfully();
        conn.close();

        // Must settle immediately to false instead of hanging forever.
        const outcome = await Promise.race([
            openedPromise.then(v => ({settled: true, value: v})),
            flushMicrotasks().then(() => ({settled: false, value: null})),
        ]);
        expect(outcome).toEqual({settled: true, value: false});
        expect(conn.state).toBe(SocketState.Closed);
        expect(conn.isSocketActive).toBe(false);
        expect(conn.isOpen).toBe(false);
        expect(sock.closed).toBe(true);

        // Late Open or TextMessage events after close() are ignored.
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.TextMessage, sequence: 2, text: "late"}
        );
        expect(conn.state).toBe(SocketState.Closed);
        expect(conn.isOpen).toBe(false);
        expect(handler.messages).toEqual([]);
        expect(handler.losses).toBe(0);
    });

    test("handles SocketEventKind.Close while Open cleanly and rejects subsequent sendTextMessage", async () => {
        const owner = createStubOwner();
        const handler = createPacketHandler();
        const conn = new SocketConnection(owner, {url: "wss://example.test/ws", headers: {}}, handler);
        const sock = hoisted.sockets[0];

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        expect(await conn.openedSuccessfully()).toBe(true);
        expect(conn.isOpen).toBe(true);
        expect(conn.state).toBe(SocketState.Open);

        // Direct Close (without preceding Closing) must transition to Closed and notify loss once.
        await sock.callback(
            {state: SocketState.Closed, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Close, sequence: 2}
        );

        expect(conn.state).toBe(SocketState.Closed);
        expect(conn.isOpen).toBe(false);
        expect(conn.isSocketActive).toBe(false);
        expect(handler.losses).toBe(1);

        // Sending after Close rejects with SocketError instead of silently dropping.
        await expect(conn.sendTextMessage("dropped")).rejects.toBeInstanceOf(SocketError);
        expect(sock.sent).toEqual([]);
    });

    test("rejects sendTextMessage when Connecting or client-closed without calling sendData", async () => {
        const owner = createStubOwner();
        const handler = createPacketHandler();
        const conn = new SocketConnection(owner, {url: "wss://example.test/ws", headers: {}}, handler);
        const sock = hoisted.sockets[0];

        await expect(conn.sendTextMessage("too-early")).rejects.toBeInstanceOf(SocketError);
        expect(sock.sent).toEqual([]);

        conn.close();
        await expect(conn.sendTextMessage("too-late")).rejects.toBeInstanceOf(SocketError);
        expect(sock.sent).toEqual([]);
    });

    test("transitions to Closed on Error while Open and ignores follow-up synthetic Closing", async () => {
        const owner = createStubOwner();
        const handler = createPacketHandler();
        const conn = new SocketConnection(owner, {url: "wss://example.test/ws", headers: {}}, handler);
        const sock = hoisted.sockets[0];

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        expect(await conn.openedSuccessfully()).toBe(true);

        await sock.callback(
            {state: SocketState.Closing, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Error, sequence: 2, error: "tls reset"}
        );
        // Synthetic Closing emitted by VMSockets after Error must be ignored.
        await sock.callback(
            {state: SocketState.Closing, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Closing, sequence: 3, error: "tls reset"}
        );

        expect(conn.state).toBe(SocketState.Closed);
        expect(conn.isOpen).toBe(false);
        expect(conn.latestError).toBe("tls reset");
        expect(handler.errors).toEqual(["tls reset"]);
        expect(handler.losses).toBe(0);
    });

    test("handler throw in onSocketMessage transitions to Closed without unhandledRejection", async () => {
        const owner = createStubOwner();
        const boom = new Error("handler exploded");
        let losses = 0;
        const handler: ISocketPacketHandler = {
            onSocketMessage() {
                throw boom;
            },
            onSocketError() {
            },
            onSocketConnectionLoss() {
                losses++;
            },
        };
        const conn = new SocketConnection(owner, {url: "wss://example.test/ws", headers: {}}, handler);
        const sock = hoisted.sockets[0];

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        expect(await conn.openedSuccessfully()).toBe(true);

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.TextMessage, sequence: 2, text: "bad"}
        );

        expect(conn.state).toBe(SocketState.Closed);
        expect(conn.isOpen).toBe(false);
        expect(sock.closed).toBe(true);
        expect(losses).toBe(1);
        await expect(conn.sendTextMessage("after-boom")).rejects.toBe(boom);
    });
});

describe("RpcConnection terminal teardown", () => {
    test("owner ending while WS is Connecting settles connectRpc immediately with zero leaked timers", async () => {
        vi.useFakeTimers();

        const owner = createStubOwner();
        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {},
        });
        const sock = hoisted.sockets[0];

        owner.end(undefined);

        const outcome = await Promise.race([
            connectPromise.then(() => "settled"),
            flushMicrotasks().then(() => "hung"),
        ]);
        expect(outcome).toBe("settled");
        expect(sock.closed).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("server disconnect between WS Open and RPC init rejects connectRpc with RPCConnectionLost (no hang)", async () => {
        vi.useFakeTimers();

        const owner = createStubOwner();
        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {},
        });
        const sock = hoisted.sockets[0];

        // WS opens, but server drops the socket (Close) before sending RPC init.
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        await flushMicrotasks();

        await sock.callback(
            {state: SocketState.Closed, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Close, sequence: 2}
        );

        await expect(connectPromise).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("owner ending between WS Open and RPC init settles connectRpc cleanly (no hang)", async () => {
        vi.useFakeTimers();

        const owner = createStubOwner();
        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {},
        });
        const sock = hoisted.sockets[0];

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Open, sequence: 1}
        );
        await flushMicrotasks();

        owner.end(undefined);

        const outcome = await Promise.race([
            connectPromise.then(() => "settled"),
            flushMicrotasks().then(() => "hung"),
        ]);
        expect(outcome).toBe("settled");
        expect(sock.closed).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("connect failure before WS Open stops TaskQueue timers and throws UnableToConnectSocketError", async () => {
        vi.useFakeTimers();

        const owner = createStubOwner();
        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {},
        });
        const sock = hoisted.sockets[0];

        await sock.callback(
            {state: SocketState.Closed, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Error, sequence: 1, error: "ECONNREFUSED"}
        );

        await expect(connectPromise).rejects.toBeInstanceOf(UnableToConnectSocketError);
        expect(vi.getTimerCount()).toBe(0);
        // Clear expected telemetry error from connect failure before afterEach assertion.
        expect(hoisted.voxmate.system.telemetry.error).toHaveBeenCalledWith("SOCKET ERR", "ECONNREFUSED");
        hoisted.voxmate.system.telemetry.error.mockClear();
    });

    test("close() rejects/clears pending requests, resolves/clears cancellations, and rejects subsequent call() with 0 leaks", async () => {
        const owner = createStubOwner();
        const seenTokens: Promise<boolean>[] = [];
        const handlerStarted = new ControllablePromise<void>();
        const releaseHandler = new ControllablePromise<void>();

        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {
                askUser: {
                    blocking: true,
                    run: async (cancel) => {
                        seenTokens.push(cancel);
                        handlerStarted.resolve();
                        await Promise.race([cancel, releaseHandler]);
                        return "answered";
                    },
                },
            },
        });
        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        const client = await connectPromise;
        const internal = client as unknown as {
            close(): void;
            _requests: Record<string, unknown>;
            _cancellations: Record<string, ControllablePromise<boolean>>;
        };

        // Start two outbound calls and one inbound server RPC (with a queued second inbound RPC).
        const call1 = client.call("op1");
        const call2 = client.call("op2");
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 3,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-1", method: "askUser", data: null}),
            }
        );
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 4,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-2", method: "askUser", data: null}),
            }
        );
        await handlerStarted;
        await flushMicrotasks();

        const queuedToken = internal._cancellations["srv-2"];
        expect(Object.keys(internal._requests)).toHaveLength(2);
        expect(Object.keys(internal._cancellations)).toHaveLength(2);

        // Close connection directly while owner is still active.
        internal.close();

        await expect(call1).rejects.toBeInstanceOf(RPCConnectionLost);
        await expect(call2).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(await seenTokens[0]).toBe(true);
        expect(await queuedToken).toBe(true);
        expect(Object.keys(internal._requests)).toEqual([]);
        expect(Object.keys(internal._cancellations)).toEqual([]);

        // Post-close call() must reject immediately without inserting into _requests.
        await expect(client.call("afterClose")).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(Object.keys(internal._requests)).toEqual([]);
        expect(Object.keys(internal._cancellations)).toEqual([]);
    });

    test("raiseFault() via SocketEventKind.Close rejects/clears pending requests, resolves/clears cancellations, and rejects subsequent call() with 0 leaks", async () => {
        const owner = createStubOwner();
        const seenTokens: Promise<boolean>[] = [];
        const handlerStarted = new ControllablePromise<void>();
        const releaseHandler = new ControllablePromise<void>();

        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {
                askUser: {
                    blocking: true,
                    run: async (cancel) => {
                        seenTokens.push(cancel);
                        handlerStarted.resolve();
                        await Promise.race([cancel, releaseHandler]);
                        return "answered";
                    },
                },
            },
        });
        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        const client = await connectPromise;
        const internal = client as unknown as {
            _requests: Record<string, unknown>;
            _cancellations: Record<string, ControllablePromise<boolean>>;
        };

        const call1 = client.call("op1");
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 3,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-1", method: "askUser", data: null}),
            }
        );
        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 4,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-2", method: "askUser", data: null}),
            }
        );
        await handlerStarted;
        await flushMicrotasks();

        const queuedToken = internal._cancellations["srv-2"];

        // Direct SocketEventKind.Close triggers onSocketConnectionLoss -> raiseFault -> terminate.
        await sock.callback(
            {state: SocketState.Closed, bufferedAmount: 0, protocol: "", extensions: ""},
            {kind: SocketEventKind.Close, sequence: 5}
        );

        await expect(call1).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(await client.faulted).toEqual({kind: "closed", detail: "Server closed the connection"});
        expect(await seenTokens[0]).toBe(true);
        expect(await queuedToken).toBe(true);
        expect(Object.keys(internal._requests)).toEqual([]);
        expect(Object.keys(internal._cancellations)).toEqual([]);

        // Post-fault call() must reject immediately without inserting into _requests.
        await expect(client.call("afterFault")).rejects.toBeInstanceOf(RPCConnectionLost);
        expect(Object.keys(internal._requests)).toEqual([]);
    });

    test("runTask() early-return when owner has ended cleans up _cancellations entry", async () => {
        const owner = createStubOwner();
        const firstStarted = new ControllablePromise<void>();
        const releaseFirst = new ControllablePromise<void>();
        let secondRan = false;

        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {
                first: {
                    blocking: true,
                    run: async () => {
                        firstStarted.resolve();
                        await releaseFirst;
                        // Synchronously end owner right as the first blocking task finishes so
                        // TaskQueue immediately pulls the queued second task before onEnd microtasks run.
                        owner.end(undefined);
                        return "first-done";
                    },
                },
                second: {
                    blocking: true,
                    run: async () => {
                        secondRan = true;
                        return "second-done";
                    },
                },
            },
        });
        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        const client = await connectPromise;
        const internal = client as unknown as {
            _cancellations: Record<string, ControllablePromise<boolean>>;
        };

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 3,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-first", method: "first", data: null}),
            }
        );
        await firstStarted;

        await sock.callback(
            {state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""},
            {
                kind: SocketEventKind.TextMessage,
                sequence: 4,
                text: JSON.stringify({protocol: "rpc", requestId: "srv-second", method: "second", data: null}),
            }
        );
        const secondToken = internal._cancellations["srv-second"];
        expect(secondToken).toBeDefined();

        // Also verify direct runTask early-return cleans up _cancellations even before close() runs.
        releaseFirst.resolve();
        await flushMicrotasks();

        expect(secondRan).toBe(false);
        expect(await secondToken).toBe(true);
        expect(Object.keys(internal._cancellations)).toEqual([]);
    });

    test("runTask() early-return deletes _cancellations even if invoked directly while owner.ended is true", async () => {
        const owner = createStubOwner();
        const connectPromise = connectRpc(owner, {
            target: {url: "wss://platform.voxmate.com/b/chat@main/ws/chat/r", headers: {}},
            events: {},
            methods: {
                noop: {
                    blocking: false,
                    run: async () => "ok",
                },
            },
        });
        const sock = hoisted.sockets[0];
        await emitOpenAndInit(sock);
        const client = await connectPromise;
        const internal = client as unknown as {
            _cancellations: Record<string, ControllablePromise<boolean>>;
            runTask(task: any): Promise<void>;
        };

        const token = new ControllablePromise<boolean>();
        internal._cancellations["req-early"] = token;
        // Mark owner ended synchronously; invoke runTask before owner.onEnd microtask runs close().
        owner.end(undefined);
        await internal.runTask({
            protocol: "rpc",
            requestId: "req-early",
            data: null,
            handler: {blocking: false, run: async () => "should-not-run"},
        });

        expect(internal._cancellations["req-early"]).toBeUndefined();
        expect(await token).toBe(true);
    });
});
