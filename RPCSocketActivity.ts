import {Sound} from "@voxmate/voxmate";
import {RichActivity} from "./RichActivity";
import {
    connectRpc,
    RpcClient,
    RpcConnectRequest,
    RpcEventHandler,
    RpcFault,
    RpcMethodHandler
} from "./RpcConnection";

export {RPCConnectionLost, RPCError, RPCProtocolError, SocketUpgradeFail} from "./RpcConnection";

const EVENTS_PROPERTY = "___voxmate_rpc_events";
const CLIENT_RPC_PROPERTY = "___voxmate_rpc_client";
const blockingProperty = Symbol("blocking");

type DecoratedHandler = ((...args: any[]) => any) & { [blockingProperty]?: boolean };

function declaredOn(target: any, prop: string): { [key: string]: any } {
    if (!target.hasOwnProperty(prop))
        target[prop] = {};
    return target[prop];
}

/*
    @subscribe / @clientRPC decorate prototype methods, so their declarations live on the
    prototype chain. Walking it at connect time is the one place they are ever read.
 */
function subscribedChannels(instance: any): { [channel: string]: DecoratedHandler[] } {

    const channels: { [channel: string]: DecoratedHandler[] } = {};

    let node = Object.getPrototypeOf(instance);
    while (node) {
        const declared = node[EVENTS_PROPERTY] || {};
        for (const channel in declared)
            channels[channel] = [...(channels[channel] ?? []), ...declared[channel]];
        node = Object.getPrototypeOf(node);
    }

    return channels;
}

function servedMethods(instance: any): { [method: string]: DecoratedHandler } {

    const methods: { [method: string]: DecoratedHandler } = {};

    let node = Object.getPrototypeOf(instance);
    while (node) {
        const declared = node[CLIENT_RPC_PROPERTY] || {};
        for (const method in declared)
            if (!methods.hasOwnProperty(method))     // the nearest prototype wins
                methods[method] = declared[method];
        node = Object.getPrototypeOf(node);
    }

    return methods;
}

function bind<TRun>(instance: any, handler: DecoratedHandler): { run: TRun, blocking: boolean } {
    return {run: handler.bind(instance) as TRun, blocking: handler[blockingProperty] !== false};
}

export function subscribe(event: string, blocking: boolean = true) {
    return function (target: any, propertyKey: string) {
        const handler = target[propertyKey] as DecoratedHandler;
        handler[blockingProperty] = blocking;
        const channels = declaredOn(target, EVENTS_PROPERTY);
        (channels[event] = channels[event] ?? []).push(handler);
    };
}

export function clientRPC(method: string, blocking: boolean = true) {
    return function (target: any, propertyKey: string) {
        const handler = target[propertyKey] as DecoratedHandler;
        handler[blockingProperty] = blocking;
        declaredOn(target, CLIENT_RPC_PROPERTY)[method] = handler;
    };
}

export interface RPCSocketOptions {
    matchTicket?: string;
    headers?: { [header: string]: string };
}

function isPlatformSocketUrl(url: string): boolean {
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#:]+)/i.exec(url);
    return match !== null && match[1].toLowerCase() === "platform.voxmate.com";
}

/*
    An ordinary activity that owns the screen for the duration of an RPC session. The
    connection is a service it holds, not a base class it inherits.
 */
export abstract class RPCSocketActivity<T = any> extends RichActivity<T> {

    private _client: RpcClient | null = null;

    // noinspection TypeScriptAbstractClassConstructorCanBeMadeProtected
    constructor(
        private readonly url: string,
        private readonly service: string,
        private readonly roomId: string,
        private readonly socketOptions: RPCSocketOptions = {}
    ) {
        super({
            loadingErrorPrompt: "Error connecting",
            loadingPrompt: "Connecting, please wait...",
        });
    }

    protected getServerUrl(): string {
        return this.url;
    }

    protected getService(): string {
        return this.service;
    }

    protected getRoomId(): string {
        return this.roomId;
    }

    protected getExtraHeaders(): { [header: string]: string } {
        const headers: { [header: string]: string } = {...(this.socketOptions.headers ?? {})};
        if (this.socketOptions.matchTicket)
            headers["X-Match-Ticket"] = this.socketOptions.matchTicket;
        return headers;
    }

    private connectRequest(): RpcConnectRequest {

        const events: { [channel: string]: RpcEventHandler[] } = {};
        const declaredChannels = subscribedChannels(this);
        for (const channel in declaredChannels)
            events[channel] = declaredChannels[channel].map(h => bind<RpcEventHandler["run"]>(this, h));

        const methods: { [method: string]: RpcMethodHandler } = {};
        const declaredMethods = servedMethods(this);
        for (const method in declaredMethods)
            methods[method] = bind<RpcMethodHandler["run"]>(this, declaredMethods[method]);

        const url = this.getServerUrl();
        const headers: { [header: string]: string } = {
            "Service": this.getService(),
            "Service-Room-Id": this.getRoomId(),
            ...this.getExtraHeaders()
        };

        if (this.socketOptions.matchTicket && !headers["X-Match-Ticket"])
            headers["X-Match-Ticket"] = this.socketOptions.matchTicket;

        if (!isPlatformSocketUrl(url))
            headers["Voxmate-User-Id"] = "***";

        return {
            target: {
                url: url,
                headers: headers
            },
            events: events,
            methods: methods
        };
    }

    private announceFault(fault: RpcFault) {
        if (this.ended)
            return;

        this.setTimeout(async () => {
            await this.runSubActivityInIsolation(async (activity) => {
                await activity.sayInfo(fault.kind === "closed"
                    ? "Server closed the connection"
                    : "Encountered an Error");
            });
            this.end(undefined);
        });
    }

    protected async init(): Promise<void> {
        await super.init();

        try {
            this._client = await connectRpc(this, this.connectRequest());
        } catch (e) {
            this.sound(Sound.Bad);
            throw e;
        }

        if (this.ended)
            return;

        this.rpc.faulted.then(fault => this.announceFault(fault));
    }

    protected get rpc(): RpcClient {
        if (!this._client)
            throw new Error("The RPC connection is not established until init() has completed");
        return this._client;
    }

    protected async run(): Promise<void | any> {
        await this.rpc.signalReady();
        return await this.runConnected();
    }

    abstract runConnected(): Promise<any>;
}
