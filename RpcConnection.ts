import voxmate, {DeregisterFunction} from "@voxmate/voxmate";
import {ControllablePromise, currentTimeMillis} from "@voxmate/voxmate/utility/common";
import {makeGloballyUniqueIdentifier} from "@voxmate/voxmate/utility/random";
import type {Activity} from "./orc";
import {TaskQueue} from "./RichActivity";
import {
    GOING_AWAY,
    LEFT_ON_PURPOSE,
    SocketConnection,
    SocketError,
    SocketTarget,
    UnableToConnectSocketError
} from "./SocketConnection";
import {
    CancellationToken,
    IRPCEndMessage,
    IRPCErrorResponse,
    IRPCEventMessage,
    IRPCInitMessage,
    IRPCMessage,
    IRPCRequest,
    IRPCRequestCancellation,
    IRPCResponse,
    isRPCEndMessage,
    isRPCErrorResponse,
    isRPCEventMessage,
    isRPCInitMessage,
    isRPCRequest,
    isRPCRequestCancellation,
    isRPCResponse
} from "./RPCUtility";

export class RPCError extends SocketError {
}

export class RPCConnectionLost extends RPCError {
}

export class RPCRefused extends RPCError {
    constructor(readonly message: string | undefined) {
        super(message);
    }
}

export type RpcHandler<TRun> = {
    readonly run: TRun;
    readonly blocking: boolean;
};

export type RpcEventHandler = RpcHandler<(data: any) => any>;
export type RpcMethodHandler = RpcHandler<(cancel: CancellationToken, data: any) => Promise<any>>;

export type RpcFault =
    | { readonly kind: "lost" }
    | { readonly kind: "ended"; readonly reason: string; readonly message?: string };

export type RpcLink = "lost" | "back";

export type RpcConnectRequest = {
    readonly target: SocketTarget;
    readonly beatMs: number;
    readonly tellsInterruptions?: boolean;
    readonly events: { [channel: string]: RpcEventHandler[] };
    readonly methods: { [method: string]: RpcMethodHandler };
    readonly onLink?: (link: RpcLink) => void;
    readonly synchronize?: () => Promise<void>;
};

export interface RpcClient {
    call<T = any>(method: string, data?: any): Promise<T>;

    on(channel: string, handler: RpcEventHandler): DeregisterFunction;

    signalReady(): void;

    afterEvents(task: () => Promise<void>): void;

    eventsHandled(): Promise<void>;

    close(): void;

    readonly faulted: Promise<RpcFault>;
}

export type RpcOwner = Pick<Activity,
    "ended" | "bindContext" | "race" | "haltIfEnded" | "setTimeout" | "onEnd" | "endWithError" | "isFlowControl">;

const ATTEMPT_PATIENCE_MS = 8_000;
const RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 5_000];
const STEADY_AFTER_MS = 5_000;
const REMEMBERED_ANSWERS = 5;
const BEAT = {text: `{"protocol":"ping"}`, reply: `{"protocol":"pong"}`};
const INTERRUPTION = {begins: `{"protocol":"away"}`, ends: `{"protocol":"back"}`};

class Question extends ControllablePromise<boolean> implements CancellationToken {

    answer: IRPCResponse | null = null;
    timeout?: number;
    private readonly _listeners = new Set<() => void>();

    constructor(timeLimitMs: number | undefined) {
        super();
        this.limitTime(timeLimitMs);
    }

    limitTime(timeLimitMs: number | undefined) {
        this.timeout = timeLimitMs === undefined ? undefined : currentTimeMillis() + timeLimitMs;
        for (const listener of [...this._listeners])
            listener();
    }

    onTimeLimitChange(handler: () => void): DeregisterFunction {
        this._listeners.add(handler);
        return () => this._listeners.delete(handler);
    }
}

type PendingCall = {
    readonly method: string;
    readonly data: any;
    readonly outcome: ControllablePromise<any>;
    waitsForState: boolean;
};

class RpcConnection implements RpcClient {

    private readonly _events: { [channel: string]: RpcEventHandler[] } = {};
    private readonly _calls = new Map<number, PendingCall>();
    private readonly _questions = new Map<string, Question>();

    private readonly _sessionId = makeGloballyUniqueIdentifier();
    private readonly _fault = new ControllablePromise<RpcFault>();
    private readonly _connected = new ControllablePromise<boolean>();
    private readonly _blockingTasks: TaskQueue<() => Promise<void>>;

    private _socket: SocketConnection | null = null;
    private _attempt = 0;
    private _failedAttempts = 0;
    private _isOnline = false;
    private _wasConnected = false;
    private _stateLoads = 0;
    private _isLoadingState = false;
    private _seen = 0;
    private _awayLimitMs = 0;
    private _lostAt: number | null = null;
    private _lastCall = 0;
    private _isReady = false;
    private _latestError = "Unknown Error";
    private _refusal: IRPCEndMessage | null = null;
    private _terminated: { readonly reason: string } | null = null;
    private _attemptedAt = 0;
    private _onlineSince = 0;
    private _clearPatience: DeregisterFunction = () => undefined;

    constructor(private readonly owner: RpcOwner, private readonly request: RpcConnectRequest) {
        for (const channel in request.events)
            this._events[channel] = [...request.events[channel]];

        this._blockingTasks = new TaskQueue(owner, (task) => task());
        this._blockingTasks.start();
        this.openSocket();
    }

    get faulted(): Promise<RpcFault> {
        return this._fault;
    }

    private openSocket() {
        if (this._terminated !== null || this.owner.ended)
            return;

        const attempt = ++this._attempt;
        this._attemptedAt = currentTimeMillis();
        const ifCurrent = (action: () => void) => {
            if (attempt === this._attempt && this._terminated === null && !this.owner.ended)
                action();
        };

        const socket = new SocketConnection(this.owner, {
            url: this.request.target.url,
            headers: {
                ...this.request.target.headers,
                "X-Session": this._sessionId,
                "X-Session-Attempt": String(attempt),
                "X-Session-Beat": String(this.request.beatMs),
                ...(this._wasConnected ? {"X-Session-Seen": String(this._seen)} : {})
            },
            options: {
                beat: {...BEAT, everyMs: this.request.beatMs},
                ...(this.request.tellsInterruptions ? {interruption: INTERRUPTION} : {})
            }
        }, {
            onSocketMessage: (message) => ifCurrent(() => this.receive(message)),
            onSocketError: (error) => ifCurrent(() => this.loseSocket(error)),
            onSocketConnectionLoss: () => ifCurrent(() => this.loseSocket("Connection closed"))
        });
        this._socket = socket;

        socket.openedSuccessfully().then(
            (opened) => ifCurrent(() => {
                if (!opened)
                    this.loseSocket(socket.latestError);
            }),
            () => undefined);

        this._clearPatience = this.owner.setTimeout(
            () => ifCurrent(() => this.loseSocket("No answer from the server")), ATTEMPT_PATIENCE_MS);
    }

    private loseSocket(error: string) {
        this._latestError = error;
        if (this._isOnline && currentTimeMillis() - this._onlineSince >= STEADY_AFTER_MS)
            this._failedAttempts = 0;
        this._isOnline = false;
        this._clearPatience();
        this._socket?.close(GOING_AWAY);
        this._socket = null;
        this._attempt++;

        if (!this._wasConnected) {
            this.terminate(error);
            return;
        }

        if (this._lostAt === null) {
            this._lostAt = currentTimeMillis();
            this.stopClocks();
            this.request.onLink?.("lost");
        } else if (currentTimeMillis() - this._lostAt >= this._awayLimitMs) {
            this._fault.resolve({kind: "lost"});
            this.terminate(error);
            return;
        }

        const delay = RETRY_DELAYS_MS[Math.min(this._failedAttempts, RETRY_DELAYS_MS.length - 1)];
        const alreadyWaited = currentTimeMillis() - this._attemptedAt;
        this._failedAttempts++;
        this.owner.setTimeout(() => this.openSocket(), Math.max(0, delay - alreadyWaited));
    }

    private stopClocks() {
        for (const question of this._questions.values())
            question.limitTime(undefined);
    }

    private terminate(reason: string) {
        if (this._terminated !== null)
            return;

        this._terminated = {reason};
        this._isOnline = false;
        this._clearPatience();
        this._blockingTasks.stop();
        this._connected.resolve(false);

        const loss = new RPCConnectionLost(reason);
        for (const {outcome} of this._calls.values())
            outcome.reject(loss);
        this._calls.clear();

        for (const question of this._questions.values())
            question.resolve(true);
        this._questions.clear();

        this._socket?.close(LEFT_ON_PURPOSE);
        this._socket = null;
    }

    private receive(message: string) {
        let msg: IRPCMessage;
        try {
            msg = JSON.parse(message) as IRPCMessage;
        } catch (e) {
            this.loseSocket("Unreadable message");
            return;
        }

        if (isRPCInitMessage(msg)) {
            this.takeInit(msg);
        } else if (isRPCEndMessage(msg)) {
            this.takeEnd(msg);
        } else if (isRPCEventMessage(msg)) {
            if (this.isNews(msg.seq))
                this.dispatchEvent(msg);
        } else if (isRPCRequestCancellation(msg)) {
            if (this.isNews(msg.seq))
                this.withdrawQuestion(msg);
        } else if (isRPCRequest(msg)) {
            this.takeQuestion(msg);
        } else if (isRPCResponse(msg) || isRPCErrorResponse(msg)) {
            this.settleCall(msg);
        }
    }

    private takeInit(init: IRPCInitMessage) {
        const isReturn = this._wasConnected;
        this._clearPatience();
        this._isOnline = true;
        this._wasConnected = true;
        this._onlineSince = currentTimeMillis();
        this._awayLimitMs = init.awayLimitMs;
        if (!init.resumed)
            this._seen = init.seen;

        if (this._lostAt !== null) {
            this._lostAt = null;
            this.request.onLink?.("back");
        }

        if (!isReturn)
            this._connected.resolve(true);
        else if (init.resumed)
            this.repeatWhatIsOpen();
        else
            void this.loadStateAgain();
    }

    private takeEnd(end: IRPCEndMessage) {
        this._refusal = end;
        if (this._wasConnected)
            this._fault.resolve({kind: "ended", reason: end.reason, message: end.message});
        this.terminate(end.reason);
    }

    private repeatWhatIsOpen() {
        for (const [callNumber, call] of this._calls)
            if (!call.waitsForState)
                this.sendCall(callNumber, call);

        for (const {answer} of this._questions.values())
            if (answer)
                this.send(answer);

        if (this._isReady && !this._isLoadingState)
            this.send({protocol: "ready"});
    }

    private async loadStateAgain() {
        const load = ++this._stateLoads;
        this._isLoadingState = true;
        for (const call of this._calls.values())
            call.waitsForState = true;

        try {
            await this.request.synchronize?.();
        } catch (e) {
            if (this._terminated === null && load === this._stateLoads)
                this.owner.endWithError(e);
            return;
        }

        if (load !== this._stateLoads)
            return;

        this._isLoadingState = false;
        for (const call of this._calls.values())
            call.waitsForState = false;
        if (this._isOnline)
            this.repeatWhatIsOpen();
    }

    private isNews(seq: number): boolean {
        if (seq <= this._seen)
            return false;
        this._seen = seq;
        return true;
    }

    private settleCall(answer: IRPCResponse | IRPCErrorResponse) {
        const callNumber = Number(answer.requestId);
        const call = this._calls.get(callNumber);
        this._calls.delete(callNumber);
        if (isRPCErrorResponse(answer))
            call?.outcome.reject(answer.message);
        else
            call?.outcome.resolve(answer.data);
    }

    private dispatchEvent(event: IRPCEventMessage) {
        const handlers = this._events[event.channel] ?? [];

        if (handlers.length === 0)
            console.warn("No handlers for", event.channel);

        for (const handler of [...handlers])
            this.dispatch(handler.blocking, () => handler.run(event.data));
    }

    private withdrawQuestion(cancellation: IRPCRequestCancellation) {
        const question = this._questions.get(cancellation.requestId);
        this._questions.delete(cancellation.requestId);
        question?.resolve(true);
    }

    private takeQuestion(request: IRPCRequest) {
        const known = this._questions.get(request.requestId);
        if (known?.answer) {
            this.send(known.answer);
            return;
        }
        if (known) {
            known.limitTime(request.timeout);
            return;
        }

        const handler = this.request.methods[request.method];
        if (!handler) {
            console.error("No client RPC handler for method", request.method);
            return;
        }

        const question = new Question(request.timeout);
        this._questions.set(request.requestId, question);
        this.dispatch(handler.blocking, async () => {
            if (question.resolved)
                return;
            const data = await handler.run(question, request.data);
            if (!question.resolved && this.isAlive)
                this.answerQuestion(request.requestId, question, data);
        });
    }

    private answerQuestion(requestId: string, question: Question, data: any) {
        question.answer = {protocol: "response", requestId: requestId, data: data ?? null};
        const answered = [...this._questions].filter(([, {answer}]) => answer !== null);
        for (const [oldId] of answered.slice(0, -REMEMBERED_ANSWERS))
            this._questions.delete(oldId);
        this.send(question.answer);
    }

    private get isAlive(): boolean {
        return this._terminated === null && !this.owner.ended;
    }

    private dispatch(blocking: boolean, run: () => any) {
        const task = async () => {
            if (!this.isAlive)
                return;
            try {
                await run();
            } catch (e) {
                console.error("RPC HANDLER ERROR", e);
                this.owner.endWithError(e);
            }
        };
        if (blocking)
            this._blockingTasks.enqueue(task);
        else
            void task();
    }

    private send(message: IRPCMessage) {
        if (this._isOnline)
            this._socket?.sendTextMessage(JSON.stringify(message)).catch((): void => undefined);
    }

    private sendCall(callNumber: number, call: PendingCall) {
        const oldestOpen = Math.min(...this._calls.keys());
        const request: IRPCRequest = {
            protocol: "rpc",
            requestId: callNumber.toString(),
            method: call.method,
            data: call.data,
            settled: oldestOpen - 1
        };
        this.send(request);
    }

    async call<T = any>(method: string, data: any = null): Promise<T> {
        if (this._terminated !== null)
            throw new RPCConnectionLost(this._terminated.reason);

        if (this.owner.ended)
            await this.owner.haltIfEnded();

        const callNumber = ++this._lastCall;
        const call: PendingCall = {method, data, outcome: new ControllablePromise<T>(), waitsForState: false};
        call.outcome.catch((): void => undefined);
        this._calls.set(callNumber, call);
        this.sendCall(callNumber, call);

        const result = await this.owner.race<T>(call.outcome);
        await this.owner.haltIfEnded();
        return result;
    }

    on(channel: string, handler: RpcEventHandler): DeregisterFunction {
        const handlers = this._events[channel] = this._events[channel] ?? [];
        handlers.push(handler);

        return () => {
            const at = handlers.indexOf(handler);
            if (at >= 0)
                handlers.splice(at, 1);
        };
    }

    signalReady() {
        if (this._isReady)
            return;

        this._isReady = true;
        if (!this._isLoadingState)
            this.send({protocol: "ready"});
    }

    afterEvents(task: () => Promise<void>) {
        this.dispatch(true, task);
    }

    async eventsHandled(): Promise<void> {
        await this._blockingTasks.drained();
    }

    async awaitConnected(): Promise<void> {
        const isConnected = await this._connected;

        if (this.owner.ended) {
            this.close();
            return;
        }

        if (isConnected)
            return;

        if (this._refusal)
            throw new RPCRefused(this._refusal.message);

        voxmate.system.telemetry.error("SOCKET ERR", this._latestError);
        console.error("SOCKET ERROR", this._latestError);
        throw new UnableToConnectSocketError(this._latestError);
    }

    close() {
        this.terminate("Connection closed");
    }
}

export async function connectRpc(owner: RpcOwner, request: RpcConnectRequest): Promise<RpcClient> {
    const connection = new RpcConnection(owner, request);
    if (owner.ended)
        connection.close();
    else
        owner.onEnd(() => connection.close());
    await connection.awaitConnected();
    return connection;
}
