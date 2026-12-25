import {DeregisterFunction, Sound} from "@voxmate/voxmate";
import {RichActivity} from "./RichActivity";
import {
    connectRpc,
    RpcClient,
    RpcConnectRequest,
    RpcEventHandler,
    RpcFault,
    RpcLink,
    RpcMethodHandler,
    RPCRefused
} from "./RpcConnection";

export {RPCConnectionLost, RPCError, RPCRefused} from "./RpcConnection";

const EVENTS_PROPERTY = "___voxmate_rpc_events";
const CLIENT_RPC_PROPERTY = "___voxmate_rpc_client";
const blockingProperty = Symbol("blocking");
const LOSS_TOLD_AFTER_MS = 3_000;
const BEAT_MS = 15_000;

type DecoratedHandler = ((...args: any[]) => any) & { [blockingProperty]?: boolean };

function declaredOn(target: any, prop: string): { [key: string]: any } {
    if (!target.hasOwnProperty(prop))
        target[prop] = {};
    return target[prop];
}

function ownDeclarations(node: any, prop: string): { [key: string]: any } {
    return node.hasOwnProperty(prop) ? node[prop] : {};
}

/*
    @subscribe / @clientRPC decorate prototype methods, so their declarations live on the
    prototype chain. Walking it at connect time is the one place they are ever read.
 */
function subscribedChannels(instance: any): { [channel: string]: DecoratedHandler[] } {

    const channels: { [channel: string]: DecoratedHandler[] } = {};

    let node = Object.getPrototypeOf(instance);
    while (node) {
        const declared = ownDeclarations(node, EVENTS_PROPERTY);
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
        const declared = ownDeclarations(node, CLIENT_RPC_PROPERTY);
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

/*
    An ordinary activity that owns the screen for the duration of an RPC session. The
    connection is a service it holds, not a base class it inherits.
 */
export abstract class RPCSocketActivity<T = any> extends RichActivity<T> {

    protected readonly beatMs: number = BEAT_MS;
    protected readonly tellsInterruptions: boolean = false;

    private _client: RpcClient | null = null;
    private _isConnectionLost = false;
    private _hasToldLoss = false;
    private _keepLossQuiet: DeregisterFunction = () => undefined;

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

        return {
            target: {
                url: url,
                headers: headers
            },
            beatMs: this.beatMs,
            tellsInterruptions: this.tellsInterruptions,
            events: events,
            methods: methods,
            onLink: (link) => this.followLink(link),
            synchronize: () => this.synchronize()
        };
    }

    private followLink(link: RpcLink) {
        this._keepLossQuiet();
        this._isConnectionLost = link === "lost";
        this.onConnectionChange();
        if (this._isConnectionLost)
            this._keepLossQuiet = this.setTimeout(() => this.tellAboutConnection(), LOSS_TOLD_AFTER_MS);
        else this.tellAboutConnection();
    }

    private tellAboutConnection() {
        this._client?.afterEvents(async () => {
            if (this._hasToldLoss === this._isConnectionLost)
                return;
            this._hasToldLoss = this._isConnectionLost;
            await this.tellAside(this._isConnectionLost ? "No connection. Trying again." : "Connected again.");
        });
    }

    protected onConnectionChange() {
    }

    protected get isConnectionLost(): boolean {
        return this._isConnectionLost;
    }

    protected tellWhileLost(sentence: string) {
        this.rpc.afterEvents(async () => {
            if (!this._isConnectionLost)
                return;
            this._hasToldLoss = true;
            await this.tellAside(sentence);
        });
    }

    protected async tellAside(sentence: string): Promise<void> {
        await this.runSubActivityInIsolation(async (activity) => {
            await activity.sayDynamicInfo(sentence);
            activity.poke();
        });
    }

    protected sentenceForFault(fault: RpcFault): string | undefined {
        return fault.kind === "lost" ? "There is still no connection." : fault.message;
    }

    protected resultOfFault(_fault: RpcFault): T | undefined {
        return undefined;
    }

    private concludeAfterFault(fault: RpcFault) {
        if (this.ended)
            return;

        this.setTimeout(async () => {
            const sentence = this.sentenceForFault(fault);
            if (sentence)
                await this.runSubActivityInIsolation(async (activity) => {
                    await activity.sayDynamicInfo(sentence);
                });
            this.end(this.resultOfFault(fault));
        });
    }

    protected async synchronize(): Promise<void> {
    }

    protected async init(): Promise<void> {
        await super.init();

        try {
            this._client = await connectRpc(this, this.connectRequest());
        } catch (e) {
            this.sound(Sound.Bad);
            if (!(e instanceof RPCRefused))
                throw e;
            await this.sayDynamicInfo(e.message ?? "You can't join this one.");
            this.end(undefined);
            return;
        }

        if (this.ended)
            return;

        this.rpc.faulted.then(fault => this.concludeAfterFault(fault));
        await this.synchronize();
    }

    protected get rpc(): RpcClient {
        if (!this._client)
            throw new Error("The RPC connection is not established until init() has completed");
        return this._client;
    }

    protected async run(): Promise<void | any> {
        this.rpc.signalReady();
        return await this.runConnected();
    }

    abstract runConnected(): Promise<any>;
}
