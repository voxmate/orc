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

    private readonly _events: { [channel: string]: RpcEventHandler[] };
    private readonly _methods: { [method: string]: RpcMethodHandler };

    private readonly _requests: { [requestId: string]: ControllablePromise<any> } = {};
    private readonly _cancellations: { [requestId: string]: ControllablePromise<boolean> } = {};

    private readonly _fault = new ControllablePromise<RpcFault>();
    private readonly _connected = new ControllablePromise<string | null>();
    private readonly _blockingTasks: TaskQueue<RpcTask>;

    private _requestId = 1;
    private readonly _socket: SocketConnection;
    private _readySent = false;
    private _terminated: { readonly reason: string } | null = null;

    constructor(private readonly owner: Activity, request: RpcConnectRequest) {
        this._events = {};
        for (const channel in request.events)
            this._events[channel] = [...request.events[channel]];
        this._methods = {...request.methods};

        this._blockingTasks = new TaskQueue<RpcTask>(owner, (task) => this.runTask(task));
        this._blockingTasks.start();

        this._socket = new SocketConnection(owner, request.target, this);
    }

    get faulted(): Promise<RpcFault> {
        return this._fault;
    }

    private terminate(reason: string) {
        if (this._terminated !== null)
            return;

        this._terminated = {reason};
        this._blockingTasks.stop();
        this._connected.resolve(null);

        const loss = new RPCConnectionLost(reason);
        for (const requestId of Object.keys(this._requests)) {
            const pending = this._requests[requestId];
            delete this._requests[requestId];
            pending.reject(loss);
        }

        for (const requestId of Object.keys(this._cancellations)) {
            const token = this._cancellations[requestId];
            delete this._cancellations[requestId];
            token.resolve(true);
        }

        this._socket.close();
    }

    private raiseFault(kind: "error" | "closed", detail: string) {
        if (this._terminated !== null)
            return;
        this._fault.resolve({kind: kind, detail: detail});
        this.terminate(detail);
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

        if (this._terminated !== null || this.owner.ended)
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
        delete this._requests[response.requestId];
        if (pending)
            pending.resolve(response.data);
    }

    private failRequest(response: IRPCErrorResponse) {
        const pending = this._requests[response.requestId];
        delete this._requests[response.requestId];
        if (pending)
            pending.reject(response.message);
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
        try {
            if (this._terminated !== null || this.owner.ended) {
                if (task.requestId)
                    this._cancellations[task.requestId]?.resolve(true);
                return;
            }

            const cancellation = task.requestId ? this._cancellations[task.requestId] : undefined;
            if (cancellation && cancellation.resolved)
                return;

            const result = task.protocol === "event"
                ? await (task.handler as RpcEventHandler).run(task.data)
                : await (task.handler as RpcMethodHandler).run(cancellation as CancellationToken, task.data);

            if (this._terminated !== null || this.owner.ended)
                return;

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
        if (this._terminated !== null)
            throw new RPCConnectionLost(this._terminated.reason);

        if (this.owner.ended)
            await this.owner.haltIfEnded();

        const request: IRPCRequest = {
            requestId: (this._requestId++).toString(),
            protocol: "rpc",
            method: method,
            data: data
        };

        const pending = new ControllablePromise<T>();
        pending.catch((): void => undefined);
        this._requests[request.requestId] = pending;

        try {
            await this.send(request);
        } catch (e) {
            delete this._requests[request.requestId];
            throw e;
        }

        if (this.owner.ended) {
            delete this._requests[request.requestId];
            await this.owner.haltIfEnded();
        }

        const result = await this.owner.race<T>(pending);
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
        if (this._terminated !== null || this._readySent)
            return;

        this._readySent = true;
        await this.send({protocol: "ready"});
    }

    // Lifecycle

    async awaitConnected(): Promise<void> {
        let opened: boolean;
        try {
            opened = await this._socket.openedSuccessfully();
        } catch (e) {
            this.terminate(e instanceof Error ? e.message : String(e));
            throw e;
        }

        if (this.owner.ended) {
            this.close();
            return;
        }

        if (!opened) {
            if (this._terminated !== null)
                throw new RPCConnectionLost(this._terminated.reason);

            const error = this._socket.latestError;
            this.terminate(error);
            voxmate.system.telemetry.error("SOCKET ERR", error);
            console.error("SOCKET ERROR", error);
            throw new UnableToConnectSocketError(error);
        }

        await this.owner.haltIfEnded();

        const connectionId = await this._connected;

        if (this.owner.ended) {
            this.close();
            return;
        }

        if (this._terminated !== null || connectionId === null)
            throw new RPCConnectionLost(this._terminated?.reason ?? "Connection closed");
    }

    close() {
        this.terminate("Connection closed");
    }
}

export async function connectRpc(owner: Activity, request: RpcConnectRequest): Promise<RpcClient> {
    const connection = new RpcConnection(owner, request);
    if (owner.ended)
        connection.close();
    else
        owner.onEnd(() => connection.close());
    await connection.awaitConnected();
    return connection;
}
