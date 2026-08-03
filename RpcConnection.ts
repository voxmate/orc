import voxmate, {DeregisterFunction} from "@voxmate/voxmate";
import {ControllablePromise, currentTimeMillis} from "@voxmate/voxmate/utility/common";
import {Activity} from "./orc";
import {TaskQueue} from "./RichActivity";
import {
    ISocketPacketHandler,
    SocketConnection,
    SocketError,
    SocketTarget,
    UnableToConnectSocketError
} from "./SocketConnection";
import {
    CancellationToken,
    IRPCErrorResponse,
    IRPCEventMessage,
    IRPCMessage,
    IRPCRequest,
    IRPCRequestCancellation,
    IRPCResponse,
    isRPCErrorResponse,
    isRPCEventMessage,
    isRPCInitMessage,
    isRPCRequest,
    isRPCRequestCancellation,
    isRPCResponse
} from "./RPCUtility";

const SECOND = 1000;

const RPC_UPGRADE_NORMAL = 5 * 60 * SECOND;
const RPC_UPGRADE_QUICK = 10 * SECOND;
const RPC_OPERATION_TIMEOUT = 5000;

export class RPCError extends SocketError {
}

export class RPCConnectionLost extends RPCError {
}

export class RPCProtocolError extends RPCError {
    constructor(readonly message: string) {
        super();
    }
}

export class SocketUpgradeFail extends RPCError {
    constructor(readonly message: string) {
        super();
    }
}

export type RpcHandler<TRun> = {
    readonly run: TRun;
    readonly blocking: boolean;
};

export type RpcEventHandler = RpcHandler<(data: any) => any>;
export type RpcMethodHandler = RpcHandler<(cancel: CancellationToken, data: any) => Promise<any>>;

/*
    Why the connection faulted. The transport reports; deciding what the user hears
    about it belongs to whoever owns the screen.
 */
export type RpcFault = {
    readonly kind: "error" | "closed";
    readonly detail: string;
};

export type RpcConnectRequest = {
    readonly target: SocketTarget;
    readonly events: { [channel: string]: RpcEventHandler[] };
    readonly methods: { [method: string]: RpcMethodHandler };
};

/*
    A live RPC connection. Socket upgrade, wire framing and task dispatch are the
    implementation's private business; consumers only ever see calls, events and faults.
 */
export interface RpcClient {
    call<T = any>(method: string, data?: any): Promise<T>;

    on(channel: string, handler: RpcEventHandler): DeregisterFunction;

    signalReady(): Promise<void>;

    readonly faulted: Promise<RpcFault>;
}

type RpcTask = {
    readonly requestId?: string;
    readonly protocol: "event" | "rpc";
    readonly handler: RpcEventHandler | RpcMethodHandler;
    readonly data: any;
};

class RpcConnection implements RpcClient, ISocketPacketHandler {

    private readonly _target: SocketTarget;
    private readonly _events: { [channel: string]: RpcEventHandler[] };
    private readonly _methods: { [method: string]: RpcMethodHandler };

    private readonly _requests: { [requestId: string]: ControllablePromise<any> } = {};
    private readonly _cancellations: { [requestId: string]: ControllablePromise<boolean> } = {};

    private readonly _fault = new ControllablePromise<RpcFault>();
    private readonly _connected = new ControllablePromise<string>();
    private readonly _blockingTasks: TaskQueue<RpcTask>;

    /*
        The one way a fault reaches a caller: every in-flight call races this, so a lost
        connection wakes them all instead of leaving them to hang on a dead socket.
     */
    private readonly _faultRaised: Promise<never> = this._fault.then(fault => {
        throw new RPCConnectionLost(fault.detail);
    });

    private _requestId = 1;
    private _socket: SocketConnection;
    private _readySocket: SocketConnection | null = null;
    private _closed = false;

    constructor(private readonly owner: Activity, request: RpcConnectRequest) {
        this._target = request.target;
        this._events = {...request.events};
        this._methods = {...request.methods};

        this._faultRaised.catch(() => undefined);

        this._blockingTasks = new TaskQueue<RpcTask>(owner, (task) => this.runTask(task));
        this._blockingTasks.start();

        this._socket = new SocketConnection(owner, request.target, this);
    }

    get faulted(): Promise<RpcFault> {
        return this._fault;
    }

    private raiseFault(kind: "error" | "closed", detail: string) {
        if (this._fault.completed)
            return;
        this._fault.resolve({kind: kind, detail: detail});
    }

    // ISocketPacketHandler

    onSocketError(error: string) {
        console.error("SOCKET ERROR", error);
        this.raiseFault("error", error);
    }

    onSocketConnectionLoss() {
        this.raiseFault("closed", "Server closed the connection");
    }

    onSocketMessage(message: string) {

        if (this._closed)
            return;

        try {
            const msg = JSON.parse(message) as IRPCMessage;

            if (isRPCResponse(msg)) {
                this.completeRequest(msg);
            } else if (isRPCRequest(msg)) {
                this.dispatchServerRequest(msg);
            } else if (isRPCEventMessage(msg)) {
                this.dispatchServerEvent(msg);
            } else if (isRPCErrorResponse(msg)) {
                this.failRequest(msg);
            } else if (isRPCInitMessage(msg)) {
                this._connected.resolve(msg.connectionId);
            } else if (isRPCRequestCancellation(msg)) {
                this.cancelServerRequest(msg);
            }

        } catch (e) {
            console.error("INVALID RPC MESSAGE", e);
            this.onSocketConnectionLoss();
        }
    }

    // Inbound protocol

    private completeRequest(response: IRPCResponse) {
        const pending = this._requests[response.requestId];
        if (pending)
            pending.resolve(response.data);
        delete this._requests[response.requestId];
    }

    private failRequest(response: IRPCErrorResponse) {
        const pending = this._requests[response.requestId];
        if (pending)
            pending.reject(response.message);
        delete this._requests[response.requestId];
    }

    private cancelServerRequest(cancellation: IRPCRequestCancellation) {
        const token = this._cancellations[cancellation.requestId];
        if (token)
            token.resolve(true);
    }

    private dispatchServerEvent(event: IRPCEventMessage) {

        const handlers = this._events[event.channel] ?? [];

        if (handlers.length === 0)
            console.warn("No handlers for", event.channel);

        for (const handler of handlers)
            this.dispatch({protocol: "event", data: event.data, handler: handler});
    }

    /*
        The cancellation token is registered here rather than where the task runs, so a
        `cancel` frame that arrives while the task is still queued still finds a token.
     */
    private dispatchServerRequest(request: IRPCRequest) {

        const handler = this._methods[request.method];

        if (!handler) {
            console.error("No client RPC handler for method", request.method);
            throw new RPCProtocolError(`No RPC handler for method: ${request.method}`);
        }

        const cancellation = new ControllablePromise<boolean>();
        if (request.timeout)
            (cancellation as CancellationToken).timeout = currentTimeMillis() + request.timeout;

        this._cancellations[request.requestId] = cancellation;

        this.dispatch({
            protocol: "rpc",
            requestId: request.requestId,
            data: request.data,
            handler: handler
        });
    }

    private dispatch(task: RpcTask) {
        if (task.handler.blocking) {
            this._blockingTasks.enqueue(task);
        } else {
            this.owner.setTimeout(async () => {
                await this.runTask(task);
            });
        }
    }

    private async runTask(task: RpcTask) {

        if (this._closed || this.owner.ended)
            return;

        try {
            const cancellation = task.requestId ? this._cancellations[task.requestId] : undefined;
            const result = task.protocol === "event"
                ? await (task.handler as RpcEventHandler).run(task.data)
                : await (task.handler as RpcMethodHandler).run(cancellation as CancellationToken, task.data);

            if (cancellation && cancellation.resolved)
                return;

            if (task.protocol === "rpc") {
                await this.send({
                    data: result,
                    protocol: "response",
                    requestId: task.requestId!
                });
            }
        } catch (e) {
            //TODO: Test this error path.
            console.error("RPC PROTO ERROR", e);
            this.owner.endWithError(e);
        } finally {
            if (task.requestId)
                delete this._cancellations[task.requestId];
        }
    }

    // Outbound protocol

    private async send(message: IRPCMessage | IRPCRequest | IRPCResponse) {
        await this._socket.sendTextMessage(JSON.stringify(message));
    }

    async call<T = any>(method: string, data: any = null): Promise<T> {

        const request: IRPCRequest = {
            requestId: (this._requestId++).toString(),
            protocol: "rpc",
            method: method,
            data: data
        };

        const pending = new ControllablePromise<T>();
        this._requests[request.requestId] = pending;

        const response = this.owner.race<T>(pending, this._faultRaised);

        await this.send(request);

        const result = await response;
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

    async signalReady() {
        if (this._readySocket === this._socket)
            return;

        this._readySocket = this._socket;
        await this.send({protocol: "ready"});
    }

    // Lifecycle

    async awaitConnected(): Promise<void> {

        const opened = await this._socket.openedSuccessfully();

        if (this.owner.ended) {
            this.close();
            return;
        }

        if (!opened) {
            const error = this._socket.latestError;
            voxmate.system.telemetry.error("SOCKET ERR", error);
            console.error("SOCKET ERROR", error);
            throw new UnableToConnectSocketError(error);
        }

        await this.owner.haltIfEnded();
        await this._connected;

        this.scheduleUpgrade(true);
    }

    close() {
        if (this._closed)
            return;
        this._closed = true;
        this._blockingTasks.stop();
        this._socket.close();
    }

    /*
        The server recycles long-lived sockets. Interleave a fresh one and hand the
        protocol over before the old one is dropped, so the consumer never sees a gap.
     */
    private scheduleUpgrade(normal: boolean) {
        this.owner.setTimeout(async () => {
            await this.upgrade();
        }, normal ? RPC_UPGRADE_NORMAL : RPC_UPGRADE_QUICK);
    }

    private async upgrade() {

        if (this._closed)
            return;

        try {
            const succeeded = await this.owner.withTimeout(false, 10000, this.replaceSocket());
            if (!succeeded)
                console.error("Unable to upgrade socket");
            this.scheduleUpgrade(succeeded);

        } catch (e) {

            if (this.owner.ended)
                return;

            console.log("Upgrade Exception", JSON.stringify(e));

            if (e instanceof SocketUpgradeFail)
                this.onSocketConnectionLoss();

            this.scheduleUpgrade(false);
        }
    }

    private async replaceSocket(): Promise<boolean> {

        const handshake = new class implements ISocketPacketHandler {

            readonly upgrade = new ControllablePromise<string>();

            onSocketConnectionLoss() {
                this.upgrade.reject(new SocketUpgradeFail("Lost connection while upgrading..."));
            }

            onSocketError(error: string) {
                console.error("SOCKET ERROR", error);
                this.upgrade.reject(new SocketUpgradeFail(`While Upgrading Got Socket Error: ${error}`));
            }

            onSocketMessage(json: string) {
                const message = JSON.parse(json) as IRPCMessage;
                if (isRPCInitMessage(message)) {
                    this.upgrade.resolve(message.connectionId);
                } else {
                    throw new RPCProtocolError("Expected an init message");
                }
            }
        };

        const replacement = new SocketConnection(this.owner, this._target, handshake);
        const cancelCloseOnEnd = this.owner.onEnd(() => replacement.close());

        const openedOk = await this.owner.resolveOrTimeout<boolean>(RPC_OPERATION_TIMEOUT,
            replacement.openedSuccessfully(), new SocketUpgradeFail("Unable to open socket in time"));

        if (!openedOk)
            throw new SocketUpgradeFail("Unable to open socket");

        const connectionId = await this.owner.resolveOrTimeout(RPC_OPERATION_TIMEOUT, handshake.upgrade,
            new SocketUpgradeFail("Unable to get connection id"));

        console.log("ConnectionId", connectionId);

        const retired = this._socket;
        await retired.replaceHandler(new SupersededSocketHandler());

        this._socket = replacement;
        await replacement.replaceHandler(this);

        retired.close();
        cancelCloseOnEnd();

        await this.signalReady();

        return true;
    }
}

/*
    The socket an upgrade retired. It is closed a beat later, and anything it still
    reports belongs to a connection nobody is listening to any more.
 */
class SupersededSocketHandler implements ISocketPacketHandler {
    onSocketConnectionLoss() {
        console.log("Parent Connection Closed");
    }

    onSocketError(error: string) {
        console.log("Parent Connection Error: " + error);
    }

    onSocketMessage(message: string) {
        console.log("Parent Connection MSG: " + message);
    }
}

export async function connectRpc(owner: Activity, request: RpcConnectRequest): Promise<RpcClient> {
    const connection = new RpcConnection(owner, request);
    owner.onEnd(() => connection.close());
    await connection.awaitConnected();
    return connection;
}
