import voxmate, {ISocketEvent, ISocketInfo, SocketEventKind, SocketId, SocketState} from "@voxmate/voxmate";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";
import {Activity} from "./orc";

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
};

export class SocketConnection {
    private readonly _socketId: SocketId;
    private readonly _openedSuccessfully = new ControllablePromise<boolean>();
    private readonly _criticalError = new ControllablePromise<Error>();

    private _handler: ISocketPacketHandler;
    private _state: SocketState = SocketState.Connecting;
    private _clientInitiatedClose = false;
    private _latestError: string = "Unknown Error";
    private _hasBeenClosed: boolean = false;

    constructor(owner: Activity, target: SocketTarget, handler: ISocketPacketHandler) {
        this._handler = handler;
        this._socketId = voxmate.sockets.openSocket(target.url, [], target.headers, async (info, evt) => {
            await owner.bindContext(() => {
                this.handleSocketEvent(info, evt);
            });
        });
    }

    private notifySocketClosing() {
        if (!this._clientInitiatedClose) {
            console.info("Server closed connected socket.");
            this._handler.onSocketConnectionLoss();
        }
    }

    private handleSocketCriticalError(err: Error) {

        this._criticalError.reject(err);
        this._openedSuccessfully.reject(err);
        this.notifySocketClosing();
        this.close();
    }

    private handleSocketEvent(info: ISocketInfo, evt: ISocketEvent) {

        if (!this.isSocketActive)
            return;

        try {
            if (this._state === SocketState.Connecting) {
                if (evt.kind === SocketEventKind.Open) {
                    this._openedSuccessfully.resolve(true);
                } else {
                    this._latestError = evt.error || "Unknown Connection Error";
                    this._openedSuccessfully.resolve(false);
                }
            } else if (this._state === SocketState.Open && evt.kind === SocketEventKind.TextMessage) {
                this._handler.onSocketMessage(evt.text!);
            } else if (evt.kind === SocketEventKind.Error) {
                const error = evt.error ?? "General Error";
                this._latestError = error;
                this._handler.onSocketError(error);

            } else if (evt.kind === SocketEventKind.Closing) {
                this.notifySocketClosing();
            }

            this._state = info.state;

        } catch (err) {
            this.handleSocketCriticalError(err as Error);
        }
    }

    private async guard() {
        // Will throw, if error is set
        if (this._criticalError.completed)
            await this._criticalError;
    }

    get isSocketActive(): boolean {

        if (this._criticalError.completed)
            return false;

        if (this._clientInitiatedClose)
            return false;

        return this._state == SocketState.Connecting || this._state == SocketState.Open;
    }

    get isOpen(): boolean {
        if (this._criticalError.completed)
            return false;
        return this._state === SocketState.Open;
    }

    get socketId(): SocketId {
        return this._socketId;
    }

    get state(): SocketState {
        return this._state;
    }

    get latestError(): string {
        return this._latestError;
    }

    async openedSuccessfully(): Promise<boolean> {
        await this.guard();
        return this._openedSuccessfully;
    }

    async replaceHandler(handler: ISocketPacketHandler) {
        await this.guard();
        this._handler = handler;
    }

    async sendTextMessage(text: string) {
        if (!this.isOpen) {
            return;
        }

        await this.guard();
        voxmate.sockets.sendData(this.socketId, text);
    }

    close() {
        this._clientInitiatedClose = true;
        if (!this._hasBeenClosed) {
            this._hasBeenClosed = true;
            if (this.isOpen)
                this._state = SocketState.Closed;
            voxmate.sockets.closeSocket(this.socketId);
        }
    }
}
