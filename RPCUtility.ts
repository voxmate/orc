import {DeregisterFunction} from "@voxmate/voxmate";

export interface CancellationToken<T = boolean> extends Promise<T> {
    readonly timeout?: number;

    onTimeLimitChange(handler: () => void): DeregisterFunction;
}

export type RPCProtocol =
    | "init"
    | "ready"
    | "rpc"
    | "response"
    | "error"
    | "event"
    | "cancel"
    | "end";

export interface IRPCMessage {
    readonly protocol: RPCProtocol;
}

export interface IRPCInitMessage extends IRPCMessage {
    readonly protocol: "init";
    readonly connectionId: string;
    readonly resumed: boolean;
    readonly seen: number;
    readonly awayLimitMs: number;
}

export interface IRPCEndMessage extends IRPCMessage {
    readonly protocol: "end";
    readonly reason: string;
    readonly message?: string;
}

export interface IRPCReadyMessage extends IRPCMessage {
    readonly protocol: "ready";
}

export interface IRPCEventMessage extends IRPCMessage {
    readonly protocol: "event";
    readonly seq: number;
    readonly channel: string;
    readonly data: any | null;
}

interface IRPCProtocolMessage extends IRPCMessage {
    readonly requestId: string;
}

export interface IRPCRequest extends IRPCProtocolMessage {
    readonly protocol: "rpc";
    readonly method: string;
    readonly data: any | null;
    readonly timeout?: number;
    readonly settled?: number;
}

export interface IRPCRequestCancellation extends IRPCProtocolMessage {
    readonly protocol: "cancel";
    readonly seq: number;
}

export interface IRPCResponse extends IRPCProtocolMessage {
    readonly protocol: "response";
    readonly data?: any | null;
}

export interface IRPCErrorResponse extends IRPCProtocolMessage {
    readonly protocol: "error";
    readonly message: string;
}

function checkProtocol(obj: any, name: RPCProtocol) {
    return obj && obj.protocol === name;
}

export function isRPCInitMessage(obj: any): obj is IRPCInitMessage {
    return checkProtocol(obj, "init");
}

export function isRPCEndMessage(obj: any): obj is IRPCEndMessage {
    return checkProtocol(obj, "end");
}

export function isRPCEventMessage(obj: any): obj is IRPCEventMessage {
    return checkProtocol(obj, "event");
}

export function isRPCResponse(obj: any): obj is IRPCResponse {
    return checkProtocol(obj, "response");
}

export function isRPCErrorResponse(obj: any): obj is IRPCErrorResponse {
    return checkProtocol(obj, "error");
}

export function isRPCRequest(obj: any): obj is IRPCRequest {
    return checkProtocol(obj, "rpc");
}

export function isRPCRequestCancellation(obj: any): obj is IRPCRequestCancellation {
    return checkProtocol(obj, "cancel");
}


// GameRoom

export enum GameRoomStatus {
    Gathering = 0,
    Playing = 1,
    GameOver = 2
}

export const GameRoomConstants = {
    getRoomStatus: "getRoomStatus",
    leave: "leave",
    roomStatus: "roomStatus",
    infoChannel: "info",
    contentChannel: "content",
    roomClosing: "roomClosing"
};
