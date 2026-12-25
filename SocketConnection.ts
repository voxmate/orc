import voxmate, {ISocketBeat, ISocketEvent, ISocketInfo, SocketEventKind, SocketId, SocketState} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import type {Activity} from "./orc";

export interface ISocketPacketHandler {
    onSocketMessage(message: string): void;

    onSocketError(error: string): void;

    onSocketConnectionLoss(): void;
}

export class SocketError {
    constructor(private readonly error?: string) {

    }
}

export class UnableToConnectSocketError extends SocketError {
    constructor(error: string) {
        super(error);
    }
}

export type SocketTarget = {
    readonly url: string;
    readonly headers: { [header: string]: string };
    readonly beat?: ISocketBeat;
};

export type SocketOwner = Pick<Activity, "bindContext">;

export const LEFT_ON_PURPOSE = 1000;
export const GOING_AWAY = 1001;

type SocketPhase =
    | { readonly kind: "connecting" }
    | { readonly kind: "open" }
    | { readonly kind: "closed"; readonly criticalError?: Error };

export class SocketConnection {
    private readonly _socketId: SocketId;
    private readonly _openedSuccessfully = new ControllablePromise<boolean>();

    private _phase: SocketPhase = {kind: "connecting"};
    private _latestError: string = "Unknown Error";

    constructor(owner: SocketOwner, target: SocketTarget, private readonly _handler: ISocketPacketHandler) {
        this._socketId = voxmate.sockets.openSocket(target.url, [], target.headers, async (info, evt) => {
            await owner.bindContext(() => {
                this.handleSocketEvent(info, evt);
            });
        }, target.beat ? {beat: target.beat} : {});
    }

    private transitionToClosed(criticalError?: Error, code: number = GOING_AWAY): boolean {
        if (this._phase.kind === "closed") {
            if (criticalError && !this._phase.criticalError)
                this._phase = {kind: "closed", criticalError};
            return false;
        }

        this._phase = criticalError ? {kind: "closed", criticalError} : {kind: "closed"};
        this._openedSuccessfully.resolve(false);
        voxmate.sockets.closeSocket(this._socketId, code);
        return true;
    }

    private handleSocketCriticalError(err: Error) {
        const closedNow = this.transitionToClosed(err);
        if (closedNow) {
            try {
                console.info("Server closed connected socket.");
                this._handler.onSocketConnectionLoss();
            } catch (notifyErr) {
                console.error("Error notifying socket connection loss", notifyErr);
            }
        }
    }

    private handleSocketEvent(_info: ISocketInfo, evt: ISocketEvent) {
        if (this._phase.kind === "closed")
            return;

        try {
            if (this._phase.kind === "connecting") {
                if (evt.kind === SocketEventKind.Open) {
                    this._phase = {kind: "open"};
                    this._openedSuccessfully.resolve(true);
                } else {
                    this._latestError = evt.error || "Unknown Connection Error";
                    this.transitionToClosed();
                }
                return;
            }

            if (evt.kind === SocketEventKind.TextMessage) {
                this._handler.onSocketMessage(evt.text!);
            } else if (evt.kind === SocketEventKind.Error) {
                const error = evt.error ?? "General Error";
                this._latestError = error;
                this.transitionToClosed();
                this._handler.onSocketError(error);
            } else if (evt.kind === SocketEventKind.Closing || evt.kind === SocketEventKind.Close) {
                this.transitionToClosed();
                console.info("Server closed connected socket.");
                this._handler.onSocketConnectionLoss();
            }
        } catch (err) {
            this.handleSocketCriticalError(err as Error);
        }
    }

    private assertNoCriticalError(): void {
        if (this._phase.kind === "closed" && this._phase.criticalError)
            throw this._phase.criticalError;
    }

    get isSocketActive(): boolean {
        return this._phase.kind !== "closed";
    }

    get isOpen(): boolean {
        return this._phase.kind === "open";
    }

    get state(): SocketState {
        switch (this._phase.kind) {
            case "connecting":
                return SocketState.Connecting;
            case "open":
                return SocketState.Open;
            case "closed":
                return SocketState.Closed;
        }
    }

    get latestError(): string {
        return this._latestError;
    }

    async openedSuccessfully(): Promise<boolean> {
        this.assertNoCriticalError();
        const opened = await this._openedSuccessfully;
        this.assertNoCriticalError();
        return opened;
    }

    async sendTextMessage(text: string) {
        this.assertNoCriticalError();
        if (this._phase.kind !== "open")
            throw new SocketError(`Cannot send text message while socket is ${this._phase.kind}`);

        voxmate.sockets.sendData(this._socketId, text);
    }

    close(code: number = GOING_AWAY) {
        this.transitionToClosed(undefined, code);
    }
}
