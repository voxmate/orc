import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from "vitest";

type SocketCallback = (info: any, evt: any) => void | Promise<void>;

interface OpenedSocket {
    id: string;
    url: string;
    protocols: string[];
    headers: Record<string, string>;
    sent: string[];
    closed: boolean;
    closedWith: number | undefined;
    beat: { text: string, reply: string, everyMs: number } | undefined;
    interruption: { begins: string, ends: string } | undefined;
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
            stayAwake: vi.fn(),
        },
        input: {
            setVoiceInputMode: vi.fn(),
            rejectGesture: vi.fn(),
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
            openSocket(url: string, protocols: string[], headers: Record<string, string>, callback: SocketCallback, options: any) {
                const record: OpenedSocket = {
                    id: `sock-${nextSocketId++}`,
                    url,
                    protocols,
                    headers: {...headers},
                    sent: [],
                    closed: false,
                    closedWith: undefined,
                    beat: options?.beat,
                    interruption: options?.interruption,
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
            closeSocket(socketId: string, code: number) {
                const sock = sockets.find(s => s.id === socketId);
                if (sock && !sock.closed) {
                    sock.closed = true;
                    sock.closedWith = code;
                }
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
            voxmate.audio.sound.mockClear();
            voxmate.system.stayAwake.mockClear();
        },
        restoreGlobal: () => {
            if (hadVoxmate)
                globals["voxmate"] = previousVoxmate;
            else
                delete globals["voxmate"];
        },
    };
});

import {SocketEventKind, SocketState, Sound} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity, Orchestrator} from "./orc";
import {TaskQueue} from "./RichActivity";
import {clientRPC, RPCConnectionLost, RPCRefused, RPCSocketActivity, RPCSocketOptions, subscribe} from "./RPCSocketActivity";
import {CancellationToken, GameRoomStatus} from "./RPCUtility";
import {GameRoomActivity} from "./GameRoomActivity";
import {GameRoomResult, leaveMatch} from "./gamecenter";
import {connectRpc, RpcConnectRequest} from "./RpcConnection";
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
        takeWhatSkips: () => null,
        useWhatCutALineShort: async (input: unknown) => input,
        playUntilCut: (_line: unknown, playing: Promise<unknown>) => playing,
        readOn: () => undefined,
        waitingFor: () => [], strikeWhatChoosesUnheard: () => undefined,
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

const AWAY_LIMIT_MS = 120_000;

async function emit(sock: OpenedSocket, kind: SocketEventKind, extra: { text?: string, error?: string } = {}): Promise<void> {
    await sock.callback({state: SocketState.Open, bufferedAmount: 0, protocol: "", extensions: ""}, {kind, sequence: 1, ...extra});
    await flushMicrotasks();
}

async function receive(sock: OpenedSocket, frame: object): Promise<void> {
    await emit(sock, SocketEventKind.TextMessage, {text: JSON.stringify(frame)});
}

async function emitOpenAndInit(sock: OpenedSocket, init: object = {}): Promise<void> {
    await emit(sock, SocketEventKind.Open);
    await receive(sock, {protocol: "init", connectionId: "conn-1", resumed: false, seen: 0, awayLimitMs: AWAY_LIMIT_MS, ...init});
}

function framesOn(sock: OpenedSocket): any[] {
    return sock.sent.map(text => JSON.parse(text));
}

function spoken(): string[] {
    return hoisted.voxmate.audio.say.mock.calls.map((args: any[]) => typeof args[0] === "string" ? args[0] : args[0].text);
}

class ProbeSocketActivity extends RPCSocketActivity<any> {
    readonly ready = new ControllablePromise<void>();
    readonly finish = new ControllablePromise<any>();
    synchronized = 0;

    protected override async synchronize(): Promise<void> {
        this.synchronized++;
    }

    constructor(url: string, service: string, roomId: string, options?: RPCSocketOptions) {
        super(url, service, roomId, options);
    }

    async runConnected(): Promise<any> {
        this.ready.resolve();
        return await this.finish;
    }

    promise(sentence: string) {
        this.tellWhileLost(sentence);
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
                text: JSON.stringify({protocol: "event", seq: 1, channel: "update", data: payload}),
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
        expect(hoisted.voxmate.audio.say).not.toHaveBeenCalled();
        expect(sock.closed).toBe(true);
    });
});

describe("RPCSocketActivity headers and subclass hooks", () => {
    test("names the room and passes matchTicket", async () => {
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
        expect(sock.headers).toMatchObject({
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

const CHAT = "wss://platform.voxmate.com/b/chat@main/ws/chat/r";

function chatRequest(extra: Partial<RpcConnectRequest> = {}): RpcConnectRequest {
    return {target: {url: CHAT, headers: {}}, beatMs: 5_000, events: {}, methods: {}, ...extra};
}

async function connected(extra: Partial<RpcConnectRequest> = {}) {
    vi.useFakeTimers();
    const owner = createStubOwner();
    const connecting = connectRpc(owner, chatRequest(extra));
    await emitOpenAndInit(hoisted.sockets[0]);
    return {owner, client: await connecting, first: hoisted.sockets[0]};
}

async function comeBack(init: object = {resumed: true}): Promise<OpenedSocket> {
    await vi.advanceTimersByTimeAsync(0);
    const sock = hoisted.sockets[hoisted.sockets.length - 1];
    await emitOpenAndInit(sock, init);
    return sock;
}

function handler(run: (data: any) => any) {
    return {blocking: false, run};
}

describe("a connection that drops", () => {

    test("goes on in the same session and says which events it has seen", async () => {
        const heard: number[] = [];
        const {first} = await connected({events: {n: [handler(data => heard.push(data))]}});
        expect(first.beat).toEqual({text: `{"protocol":"ping"}`, reply: `{"protocol":"pong"}`, everyMs: 5_000});
        expect(first.headers).toMatchObject({"X-Session-Attempt": "1", "X-Session-Beat": "5000"});
        expect(first.headers["X-Session-Seen"]).toBeUndefined();
        await receive(first, {protocol: "event", seq: 1, channel: "n", data: 1});
        await receive(first, {protocol: "event", seq: 4, channel: "n", data: 4});

        await emit(first, SocketEventKind.Error, {error: "tls reset"});
        const second = await comeBack();

        expect(second.headers["X-Session"]).toBe(first.headers["X-Session"]);
        expect(second.headers["X-Session-Seen"]).toBe("4");
        expect(Number(second.headers["X-Session-Attempt"])).toBeGreaterThan(1);
        await receive(second, {protocol: "event", seq: 4, channel: "n", data: 4});
        await receive(second, {protocol: "event", seq: 5, channel: "n", data: 5});
        expect(heard).toEqual([1, 4, 5]);
    });

    test("repeats the calls without an answer, under their old numbers, and then says that it is ready", async () => {
        const {client, first} = await connected();
        client.signalReady();
        const answered = client.call("a");
        const lost = client.call("b", {x: 1});
        await flushMicrotasks();
        await receive(first, {protocol: "response", requestId: "1", data: "A"});
        expect(await answered).toBe("A");

        await emit(first, SocketEventKind.Closing);
        const whileOffline = client.call("c");
        const second = await comeBack();

        expect(framesOn(second)).toEqual([
            {protocol: "rpc", requestId: "2", method: "b", data: {x: 1}, settled: 1},
            {protocol: "rpc", requestId: "3", method: "c", data: null, settled: 1},
            {protocol: "ready"},
        ]);
        await receive(second, {protocol: "response", requestId: "2", data: "B"});
        await receive(second, {protocol: "error", requestId: "3", message: "no"});
        expect(await lost).toBe("B");
        await expect(whileOffline).rejects.toBe("no");
    });

    test("tries at once, then ever more slowly, and stops waiting for an attempt that hangs", async () => {
        const {first} = await connected();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        const openedAt: number[] = [];
        const start = Date.now();
        for (let elapsed = 0; elapsed <= 40_000; elapsed += 250) {
            while (openedAt.length < hoisted.sockets.length - 1) {
                openedAt.push(Date.now() - start);
                if (openedAt.length <= 4)
                    await emit(hoisted.sockets[openedAt.length], SocketEventKind.Error, {error: "unreachable"});
            }
            await vi.advanceTimersByTimeAsync(250);
        }

        const waits = openedAt.slice(1).map((at, index) => Math.round((at - openedAt[index]) / 1_000));
        expect(waits.slice(0, 6)).toEqual([1, 2, 4, 5, 8, 8]);
        expect(hoisted.sockets.slice(0, -1).every(sock => sock.closed)).toBe(true);
    });

    test("does not hammer a room that answers and hangs up again, and starts over after a connection that held", async () => {
        const {first} = await connected();
        const start = Date.now();
        const waits: number[] = [];
        let dropped = first;
        for (let losses = 1; losses <= 5; losses++) {
            const lostAt = Date.now() - start;
            await emit(dropped, SocketEventKind.Error, {error: "gone"});
            const opened = hoisted.sockets.length;
            while (hoisted.sockets.length === opened)
                await vi.advanceTimersByTimeAsync(250);
            waits.push(Math.round((Date.now() - start - lostAt) / 1_000));
            dropped = hoisted.sockets[opened];
            await emitOpenAndInit(dropped, {resumed: true});
        }
        expect(waits).toEqual([0, 1, 2, 4, 5]);

        await vi.advanceTimersByTimeAsync(6_000);
        await emit(dropped, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(0);
        expect(hoisted.sockets).toHaveLength(7);
    });

    test("ignores what an abandoned attempt still says", async () => {
        const heard: number[] = [];
        const {first} = await connected({events: {n: [handler(data => heard.push(data))]}});
        await emit(first, SocketEventKind.Error, {error: "gone"});
        const second = await comeBack();

        await receive(first, {protocol: "event", seq: 9, channel: "n", data: 9});
        await receive(second, {protocol: "event", seq: 1, channel: "n", data: 1});
        expect(heard).toEqual([1]);
    });

    test("loads the state before it repeats calls when the room has lost the session", async () => {
        let client: any;
        const {client: connection, first} = await connected({synchronize: async () => void await client.call("load")});
        client = connection;
        client.signalReady();
        void client.call("post", "hello").catch(() => undefined);
        await emit(first, SocketEventKind.Error, {error: "gone"});

        const second = await comeBack({resumed: false, seen: 70});
        expect(framesOn(second).map(frame => frame.method ?? frame.protocol)).toEqual(["load"]);
        await receive(second, {protocol: "response", requestId: framesOn(second)[0].requestId, data: null});
        expect(framesOn(second).map(frame => frame.method ?? frame.protocol)).toEqual(["load", "post", "ready"]);

        await emit(second, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(1_000);
        expect((await comeBack()).headers["X-Session-Seen"]).toBe("70");
    });

    test("a load that a second loss interrupted holds nothing up", async () => {
        let client: any;
        const {client: connection, first} = await connected({synchronize: async () => void await client.call("load")});
        client = connection;
        client.signalReady();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        const second = await comeBack({resumed: false, seen: 7});
        await emit(second, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(1_000);

        const third = await comeBack({resumed: false, seen: 9});
        const [load] = framesOn(third);
        await receive(third, {protocol: "response", requestId: load.requestId, data: null});

        expect(framesOn(third).map(frame => frame.method ?? frame.protocol)).toEqual(["load", "load", "ready"]);
    });

    test("gives up when the room has given up, and rejects what is open", async () => {
        const {client, first} = await connected();
        const rejected = expect(client.call("never")).rejects.toBeInstanceOf(RPCConnectionLost);
        await emit(first, SocketEventKind.Error, {error: "gone"});
        let fault: any = null;
        void client.faulted.then(found => fault = found);

        await vi.advanceTimersByTimeAsync(AWAY_LIMIT_MS - 1_000);
        expect(fault).toBeNull();
        await vi.advanceTimersByTimeAsync(15_000);

        expect(fault).toEqual({kind: "lost"});
        await rejected;
        await expect(client.call("later")).rejects.toBeInstanceOf(RPCConnectionLost);
        const attempts = hoisted.sockets.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(hoisted.sockets).toHaveLength(attempts);
    });

    test("does not come back after the room ended the session", async () => {
        const {client, first} = await connected();
        await receive(first, {protocol: "end", reason: "replaced", message: "You are now connected on another phone."});
        await emit(first, SocketEventKind.Closing);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(await client.faulted).toEqual({kind: "ended", reason: "replaced", message: "You are now connected on another phone."});
        expect(hoisted.sockets).toHaveLength(1);
    });
});

describe("questions of the room", () => {

    function asking() {
        const asked: any[] = [];
        const answers: ControllablePromise<any>[] = [];
        const move = {
            blocking: false,
            run: (cancel: CancellationToken) => {
                asked.push(cancel);
                answers.push(new ControllablePromise<any>());
                return answers[answers.length - 1];
            },
        };
        return {asked, answers, methods: {move}};
    }

    test("an open question that is repeated only gets its new time limit", async () => {
        const {asked, methods} = asking();
        const {first} = await connected({methods});
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 30_000});
        let changes = 0;
        asked[0].onTimeLimitChange(() => changes++);
        expect(asked[0].timeout - Date.now()).toBe(30_000);

        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null});
        expect(asked[0].timeout).toBeUndefined();
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 12_000});

        expect(asked[0].timeout - Date.now()).toBe(12_000);
        expect(asked).toHaveLength(1);
        expect(changes).toBe(2);
    });

    test("an answer given without a connection is sent first after the return, and again when asked again", async () => {
        const {asked, answers, methods} = asking();
        const {first} = await connected({methods});
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 30_000});
        await emit(first, SocketEventKind.Error, {error: "gone"});
        answers[0].resolve("e4");
        await flushMicrotasks();

        const second = await comeBack();
        const answer = {protocol: "response", requestId: "q1", data: "e4"};
        expect(framesOn(second)).toEqual([answer]);
        await receive(second, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 12_000});
        expect(framesOn(second)).toEqual([answer, answer]);
        expect(asked).toHaveLength(1);
    });

    test("a withdrawn question is cancelled and never answered", async () => {
        const {asked, answers, methods} = asking();
        const {first} = await connected({methods});
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null});
        await receive(first, {protocol: "cancel", seq: 1, requestId: "q1"});
        expect(await asked[0]).toBe(true);
        answers[0].resolve("too late");
        await flushMicrotasks();
        expect(first.sent).toEqual([]);
    });
});

describe("the end of a connection", () => {

    test("the owner ending while the socket opens settles connectRpc and leaves no timers", async () => {
        vi.useFakeTimers();
        const owner = createStubOwner();
        const connecting = connectRpc(owner, chatRequest());
        owner.end(undefined);
        await connecting;
        expect(hoisted.sockets[0].closed).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    test("an owner that ends says goodbye with a normal close, a lost line does not", async () => {
        const {owner, first} = await connected();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        expect(first.closedWith).toBe(1001);
        const second = await comeBack();
        owner.end(undefined);
        await flushMicrotasks();
        expect(second.closedWith).toBe(1000);
        expect(vi.getTimerCount()).toBe(0);
    });

    test.each([
        ["the socket does not open", async (sock: OpenedSocket) => emit(sock, SocketEventKind.Error, {error: "ECONNREFUSED"})],
        ["the room never greets", async () => void await vi.advanceTimersByTimeAsync(8_000)],
        ["the line drops before the greeting", async (sock: OpenedSocket) => {
            await emit(sock, SocketEventKind.Open);
            await emit(sock, SocketEventKind.Closing);
        }],
    ])("a first connection fails when %s", async (_name, happen) => {
        vi.useFakeTimers();
        const connecting = connectRpc(createStubOwner(), chatRequest());
        const failure = expect(connecting).rejects.toBeInstanceOf(UnableToConnectSocketError);
        await happen(hoisted.sockets[0]);
        await failure;
        expect(vi.getTimerCount()).toBe(0);
        expect(hoisted.sockets).toHaveLength(1);
        expect(hoisted.voxmate.system.telemetry.error).toHaveBeenCalled();
        hoisted.voxmate.system.telemetry.error.mockClear();
    });

    test("a refusal carries the sentence of the room", async () => {
        const connecting = connectRpc(createStubOwner(), chatRequest());
        const failure = expect(connecting).rejects.toMatchObject({message: "This game was called off before you came."});
        await emit(hoisted.sockets[0], SocketEventKind.Open);
        await receive(hoisted.sockets[0], {protocol: "end", reason: "forbidden", message: "This game was called off before you came."});
        await failure;
        await expect(connecting).rejects.toBeInstanceOf(RPCRefused);
    });

    test("events that wait are handled in order, and eventsHandled waits for them", async () => {
        const heard: string[] = [];
        const speaking = new ControllablePromise<void>();
        const slow = {blocking: true, run: async (data: string) => {
            await speaking;
            heard.push(data);
        }};
        const {client, first} = await connected({events: {info: [slow]}});
        await receive(first, {protocol: "event", seq: 1, channel: "info", data: "one"});
        await receive(first, {protocol: "event", seq: 2, channel: "info", data: "two"});
        client.afterEvents(async () => void heard.push("three"));
        let isHandled = false;
        void client.eventsHandled().then(() => isHandled = true);
        await vi.advanceTimersByTimeAsync(5);
        expect([heard, isHandled]).toEqual([[], false]);

        speaking.resolve();
        await vi.advanceTimersByTimeAsync(5);
        expect([heard, isHandled]).toEqual([["one", "two", "three"], true]);
    });
});

describe("what the user hears about the connection", () => {

    async function startProbe(): Promise<{ activity: ProbeSocketActivity, first: OpenedSocket }> {
        vi.useFakeTimers();
        const activity = new ProbeSocketActivity(CHAT, "chat", "r");
        void startActivity(activity).catch(() => undefined);
        await flushMicrotasks();
        const first = hoisted.sockets[0];
        await emitOpenAndInit(first);
        await activity.ready;
        await vi.advanceTimersByTimeAsync(5);
        return {activity, first};
    }

    test("nothing about a loss of a moment", async () => {
        const {activity, first} = await startProbe();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(2_900);
        await comeBack();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(spoken()).toEqual([]);
        expect(activity.synchronized).toBe(1);
    });

    test("one sentence for the loss and one for the return", async () => {
        const {first} = await startProbe();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(7_000);
        expect(spoken()).toEqual(["No connection. Trying again."]);
        await vi.advanceTimersByTimeAsync(2_000);
        await comeBack();
        await vi.advanceTimersByTimeAsync(50);
        expect(spoken()).toEqual(["No connection. Trying again.", "Connected again."]);
    });

    test("the return after a promise that depends on it, however soon it comes", async () => {
        const {activity, first} = await startProbe();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        activity.promise("Your message will be sent when you are connected again.");
        await vi.advanceTimersByTimeAsync(500);
        const second = await comeBack();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(spoken()).toEqual(["Your message will be sent when you are connected again.", "Connected again."]);

        activity.promise("Your message will be sent when you are connected again.");
        await vi.advanceTimersByTimeAsync(50);
        expect(spoken()).toHaveLength(2);
        expect(second.closed).toBe(false);
    });

    test("the loss is not told again after such a promise", async () => {
        const {activity, first} = await startProbe();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        activity.promise("Your message will be sent when you are connected again.");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(spoken()).toEqual(["Your message will be sent when you are connected again."]);
    });

    test("that there is no return, and then the activity ends", async () => {
        const {activity, first} = await startProbe();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(AWAY_LIMIT_MS + 15_000);
        expect(spoken()).toEqual(["No connection. Trying again.", "There is still no connection."]);
        expect(activity.ended).toBe(true);
    });

    test("why the room ended the session", async () => {
        const {activity, first} = await startProbe();
        await receive(first, {protocol: "end", reason: "replaced", message: "You are now connected on another phone."});
        await vi.advanceTimersByTimeAsync(50);
        expect(spoken()).toEqual(["You are now connected on another phone."]);
        expect(activity.ended).toBe(true);
    });
});

describe("a match", () => {

    class ProbeGame extends GameRoomActivity {
        readonly abandoned = new ControllablePromise<void>();
        readonly turn = new ControllablePromise<string>();

        override async makePlayingActivity(): Promise<Activity> {
            const {abandoned} = this;
            return new class extends Activity {
                protected async run() {
                    await abandoned;
                    throw GameRoomActivity.AbandonGame;
                }
            }();
        }

        async move(cancel: CancellationToken): Promise<string | undefined> {
            return await this.registerPlayerAction(cancel, this.turn);
        }
    }

    clientRPC("move", false)(ProbeGame.prototype, "move");

    async function startMatch(status = GameRoomStatus.Playing) {
        vi.useFakeTimers();
        const game = new ProbeGame("wss://platform.voxmate.com/b/fourcolors@main/ws/fourcolors/m", "fourcolors", "m");
        let result: GameRoomResult | undefined;
        const over = startActivity(game).then(found => result = found);
        await flushMicrotasks();
        const [first] = hoisted.sockets;
        await emitOpenAndInit(first);
        const [question] = framesOn(first);
        expect(question).toMatchObject({protocol: "rpc", method: "getRoomStatus"});
        await receive(first, {protocol: "response", requestId: question.requestId, data: status});
        await vi.advanceTimersByTimeAsync(5);
        return {game, first, over, resultNow: () => result};
    }

    const sounds = () => hoisted.voxmate.audio.sound.mock.calls.map(([sound]: any[]) => sound);

    test("tells the room when the player leaves, and does not go before the room has heard it", async () => {
        const {game, first, over, resultNow} = await startMatch();
        game.abandoned.resolve();
        await vi.advanceTimersByTimeAsync(1_000);
        const leave = framesOn(first).find(frame => frame.method === "leave");
        expect([leave.protocol, resultNow(), first.closed]).toEqual(["rpc", undefined, false]);

        await receive(first, {protocol: "response", requestId: leave.requestId, data: true});
        await vi.advanceTimersByTimeAsync(5);
        expect(await over).toBe("abandon");
        expect(first.closedWith).toBe(1000);
    });

    test("lets the player go after three seconds when the room does not answer", async () => {
        const {game, first, resultNow} = await startMatch();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        game.abandoned.resolve();
        await vi.advanceTimersByTimeAsync(2_900);
        expect(resultNow()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(200);
        expect(resultNow()).toBe("abandon");
    });

    test("ends with what the room says, after its last sentences", async () => {
        const {first, over} = await startMatch();
        await receive(first, {protocol: "event", seq: 1, channel: "info", data: "Bob left the game."});
        await receive(first, {protocol: "event", seq: 2, channel: "info", data: "Congratulations, you won!"});
        await receive(first, {protocol: "event", seq: 3, channel: "roomStatus", data: GameRoomStatus.GameOver});
        await receive(first, {protocol: "event", seq: 4, channel: "roomClosing", data: "left"});
        await vi.advanceTimersByTimeAsync(50);
        expect(await over).toBe("left");
        expect(spoken()).toEqual(["Bob left the game.", "Congratulations, you won!", "Game over"]);
    });

    test("says that the game could not wait when there is no way back", async () => {
        const {first, resultNow} = await startMatch();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(AWAY_LIMIT_MS + 15_000);
        expect(resultNow()).toBe("lost");
        expect(spoken()).toEqual(["No connection. Trying again.", "There is still no connection. The game could not wait any longer."]);
    });

    test("ticks towards the end of the time that is really left", async () => {
        const {game, first} = await startMatch();
        const ask = (timeout?: number) => receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout});
        await ask(30_000);
        await vi.advanceTimersByTimeAsync(10_500);
        expect(sounds()).toEqual([Sound.Tick]);

        await ask();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sounds()).toEqual([Sound.Tick, Sound.StopSounds]);

        await ask(12_000);
        await vi.advanceTimersByTimeAsync(2_500);
        expect(sounds()).toEqual([Sound.Tick, Sound.StopSounds, Sound.TickFast]);
        game.turn.resolve("e4");
        await vi.advanceTimersByTimeAsync(5);
        expect(sounds()).toEqual([Sound.Tick, Sound.StopSounds, Sound.TickFast, Sound.StopSounds]);
        expect(framesOn(first).pop()).toEqual({protocol: "response", requestId: "q1", data: "e4"});
    });

    test("does not tick while the connection is gone, because the clock of the match stands still", async () => {
        const {first} = await startMatch();
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 30_000});
        await vi.advanceTimersByTimeAsync(5_000);
        await emit(first, SocketEventKind.Error, {error: "gone"});
        await vi.advanceTimersByTimeAsync(40_000);
        expect(sounds()).toEqual([]);

        const back = await comeBack();
        await receive(back, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 25_000});
        await vi.advanceTimersByTimeAsync(5_500);
        expect(sounds()).toEqual([Sound.Tick]);
    });

    test("lets the engine say when something else has the phone, which a chat does not", async () => {
        const {first} = await startMatch();
        expect(first.interruption).toEqual({begins: `{"protocol":"away"}`, ends: `{"protocol":"back"}`});

        const connecting = connectRpc(createStubOwner(), chatRequest());
        const chat = hoisted.sockets[1];
        await emitOpenAndInit(chat);
        await connecting;
        expect(chat.interruption).toBeUndefined();
    });

    const awakeFor = () => hoisted.voxmate.system.stayAwake.mock.calls.map(([ms]: any[]) => Math.round(ms / 1_000));

    test("keeps a locked phone awake in the player's own turn, and until the move has arrived", async () => {
        const {game, first} = await startMatch();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(awakeFor()).toEqual([]);

        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 30_000});
        expect(awakeFor()).toEqual([35]);
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null});
        expect(awakeFor()).toEqual([35, 180]);

        game.turn.resolve("e4");
        await vi.advanceTimersByTimeAsync(5);
        expect(awakeFor()).toEqual([35, 180, 15]);
    });

    test("keeps a locked phone awake while the connection of a match is lost, so that it can come back", async () => {
        const {first} = await startMatch();
        await emit(first, SocketEventKind.Error, {error: "gone"});
        expect(awakeFor()).toEqual([180]);
        await comeBack();
        expect(awakeFor()).toEqual([180, 0]);
    });

    test("stays awake with a move that could not leave the phone", async () => {
        const {game, first} = await startMatch();
        await receive(first, {protocol: "rpc", requestId: "q1", method: "move", data: null, timeout: 30_000});
        game.turn.resolve("e4");
        await vi.advanceTimersByTimeAsync(5);
        await vi.advanceTimersByTimeAsync(6_000);
        await emit(first, SocketEventKind.Error, {error: "no sign of life"});
        expect(awakeFor()).toEqual([35, 15, 180]);
        await vi.advanceTimersByTimeAsync(0);
        await comeBack();
        expect(awakeFor()).toEqual([35, 15, 180, 15]);
    });

    test("can be left from outside the room, with the ticket", async () => {
        const owner = createStubOwner();
        const leaving = leaveMatch(owner, "fourcolors", {action: "play", server: CHAT, roomId: "m", matchTicket: "a.b.c"});
        const [sock] = hoisted.sockets;
        expect(sock.headers).toMatchObject({Service: "fourcolors", "Service-Room-Id": "m", "X-Match-Ticket": "a.b.c"});
        await emitOpenAndInit(sock);
        const [leave] = framesOn(sock);
        expect(leave).toMatchObject({protocol: "rpc", method: "leave"});
        await receive(sock, {protocol: "response", requestId: leave.requestId, data: true});
        await leaving;
        expect(sock.closedWith).toBe(1000);
    });
});
