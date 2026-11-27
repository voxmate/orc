import {voxmate, type IHttpResult} from "@voxmate/voxmate";

const PLATFORM_BACKEND_BASE = "https://platform.voxmate.com/b/";
const PLATFORM_BACKEND_WS_BASE = "wss://platform.voxmate.com/b/";
const DEFAULT_BRANCH = "main";
const SHA_HEADER = "x-voxmate-sha";

let updateCheckRequested = false;

export type ClientFor<C extends abstract new (...a: any[]) => any> = {
    [K in keyof InstanceType<C> as InstanceType<C>[K] extends (i: any) => Promise<any> ? K : never]: InstanceType<C>[K]
};

export class BackendCallError extends Error {
    constructor(readonly status: number, override readonly message: string) {
        super(message);
    }
}

export function useBackend<C extends abstract new (...a: any[]) => any>(branch: string = DEFAULT_BRANCH): ClientFor<C> {
    const ident = voxmate.system.reflection.getVoxletManifest().ident;
    const script = `${tenantNameOf(ident)}@${branch}`;
    return new Proxy({} as ClientFor<C>, {
        get(_target, action) {
            if (typeof action !== "string")
                return undefined;
            return (input: unknown) => dispatch(script, action, input);
        }
    });
}

export function tenantNameOf(ident: string): string {
    const base = ident.split("@")[0];
    if (base.startsWith("system:"))
        return base.slice("system:".length);
    const slash = base.lastIndexOf("/");
    if (slash >= 0 && slash < base.length - 1)
        return base.slice(slash + 1);
    return base;
}

export function backendUrl(ident?: string, path: string = "", branch: string = DEFAULT_BRANCH): string {
    const resolvedIdent = ident || voxmate.system.reflection.getVoxletManifest().ident;
    return `${PLATFORM_BACKEND_BASE}${tenantNameOf(resolvedIdent)}@${branch}${normalizePath(path)}`;
}

export function backendSocketUrl(ident?: string, path: string = "", branch: string = DEFAULT_BRANCH): string {
    const resolvedIdent = ident || voxmate.system.reflection.getVoxletManifest().ident;
    return `${wsBase()}${tenantNameOf(resolvedIdent)}@${branch}${normalizePath(path)}`;
}

function normalizePath(path: string): string {
    if (!path)
        return "";
    return path.startsWith("/") ? path : `/${path}`;
}

function wsBase(): string {
    const override = (globalThis as Record<string, unknown>)["PLATFORM_BACKEND_WS_BASE"];
    if (typeof override === "string" && override.length > 0)
        return override.endsWith("/") ? override : `${override}/`;
    return PLATFORM_BACKEND_WS_BASE;
}

async function dispatch(script: string, action: string, input: unknown): Promise<unknown> {
    const envelope = JSON.stringify({action: action, input: input === undefined ? {} : input});
    const response = await voxmate.http.request(PLATFORM_BACKEND_BASE + script, "POST", envelope, {});
    detectBackendSkew(response);
    if (response.code >= 200 && response.code < 300)
        return response.isValidJson ? JSON.parse(response.content!) : null;
    throw new BackendCallError(response.code, errorOf(response.content));
}

function detectBackendSkew(response: IHttpResult): void {
    if (updateCheckRequested)
        return;
    const stamp = headerValueOf(response, SHA_HEADER);
    if (stamp === null)
        return;
    const signature = voxmate.system.reflection.getVoxletManifest().signature;
    if (!signature || stamp === signature)
        return;
    updateCheckRequested = true;
    voxmate.system.requestVoxletUpdateCheck();
}

function headerValueOf(response: IHttpResult, name: string): string | null {
    const headers = response.headers ?? {};
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name) {
            const values = headers[key];
            if (values && values.length > 0)
                return values[0];
        }
    }
    return null;
}

function errorOf(content: string | null): string {
    if (content) {
        try {
            const parsed = JSON.parse(content);
            if (parsed && typeof parsed.error === "string")
                return parsed.error;
        } catch (e) {
        }
    }
    return "backend call failed";
}
