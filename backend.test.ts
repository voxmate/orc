import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";

const hoisted = vi.hoisted(() => {
    let manifest = {ident: "github.com/voxmate/voxlets/tictactoe", signature: "sha-1"};
    const requests: Array<{url: string; method: string; body: string; headers: Record<string, string>; safeToRepeat?: boolean}> = [];
    let rejection: unknown = undefined;
    let nextResponse = {
        ok: true,
        code: 200,
        time: 1,
        content: JSON.stringify({ok: true}),
        isValidJson: true,
        contentType: "application/json",
        headers: {} as Record<string, string[]>,
    };
    const voxmate = {
        system: {
            reflection: {
                getVoxletManifest: () => manifest,
            },
            requestVoxletUpdateCheck: vi.fn(),
        },
        http: {
            request: vi.fn(async (url: string, method: string, body: string, headers: Record<string, string>, options?: {safeToRepeat?: boolean}) => {
                requests.push({url, method, body, headers, safeToRepeat: options?.safeToRepeat});
                if (rejection !== undefined)
                    throw rejection;
                return nextResponse;
            }),
        },
    };
    (globalThis as Record<string, unknown>)["voxmate"] = voxmate;
    return {
        voxmate,
        requests,
        setManifest: (next: {ident: string; signature?: string}) => {
            manifest = {ident: next.ident, signature: next.signature ?? ""};
        },
        setNextResponse: (next: Partial<typeof nextResponse>) => {
            nextResponse = {...nextResponse, ...next};
        },
        rejectWith: (next: unknown) => {
            rejection = next;
        },
    };
});

import {
    BackendCallError,
    backendSocketUrl,
    backendUrl,
    isUnanswered,
    tenantNameOf,
    useBackend,
} from "./backend";

beforeEach(() => {
    hoisted.requests.length = 0;
    hoisted.voxmate.http.request.mockClear();
    hoisted.rejectWith(undefined);
    hoisted.setManifest({ident: "github.com/voxmate/voxlets/tictactoe", signature: "sha-1"});
    hoisted.setNextResponse({
        ok: true,
        code: 200,
        content: JSON.stringify({ok: true}),
        isValidJson: true,
        headers: {},
    });
    delete (globalThis as Record<string, unknown>)["PLATFORM_BACKEND_WS_BASE"];
});

afterEach(() => {
    delete (globalThis as Record<string, unknown>)["PLATFORM_BACKEND_WS_BASE"];
});

describe("tenantNameOf", () => {
    test("derives tenant name from system, github, versioned @ref, and bare idents", () => {
        expect(tenantNameOf("system:gamecenter")).toBe("gamecenter");
        expect(tenantNameOf("system:radio@staging")).toBe("radio");
        expect(tenantNameOf("github.com/voxmate/voxlets/tictactoe")).toBe("tictactoe");
        expect(tenantNameOf("github.com/alice/voxlets/chess@v1.2.3")).toBe("chess");
        expect(tenantNameOf("chat")).toBe("chat");
    });
});

describe("backendSocketUrl", () => {
    test("defaults to current manifest ident and main branch", () => {
        expect(backendSocketUrl()).toBe("wss://platform.voxmate.com/b/tictactoe@main");
    });

    test("normalizes path with or without leading slash", () => {
        expect(backendSocketUrl(undefined, "/ws/tictactoe/r1"))
            .toBe("wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r1");
        expect(backendSocketUrl(undefined, "ws/tictactoe/r1"))
            .toBe("wss://platform.voxmate.com/b/tictactoe@main/ws/tictactoe/r1");
    });

    test("accepts an explicit ident and optional branch", () => {
        expect(backendSocketUrl("system:gamecenter", "/ws/purgatory/p-42"))
            .toBe("wss://platform.voxmate.com/b/gamecenter@main/ws/purgatory/p-42");
        expect(backendSocketUrl("github.com/alice/voxlets/chess@v2", "ws/chess/room-9", "dev"))
            .toBe("wss://platform.voxmate.com/b/chess@dev/ws/chess/room-9");
    });

    test("respects PLATFORM_BACKEND_WS_BASE override with or without trailing slash", () => {
        (globalThis as Record<string, unknown>)["PLATFORM_BACKEND_WS_BASE"] = "ws://127.0.0.1:8787/b";
        expect(backendSocketUrl("github.com/voxmate/voxlets/chat", "/ws/chat/chatroom"))
            .toBe("ws://127.0.0.1:8787/b/chat@main/ws/chat/chatroom");

        (globalThis as Record<string, unknown>)["PLATFORM_BACKEND_WS_BASE"] = "ws://127.0.0.1:8787/b/";
        expect(backendSocketUrl("github.com/voxmate/voxlets/chat", "ws/chat/chatroom"))
            .toBe("ws://127.0.0.1:8787/b/chat@main/ws/chat/chatroom");
    });
});

describe("backendUrl", () => {
    test("derives HTTP backend URL using the same tenant and path normalization", () => {
        expect(backendUrl()).toBe("https://platform.voxmate.com/b/tictactoe@main");
        expect(backendUrl("system:gamecenter", "/jwks"))
            .toBe("https://platform.voxmate.com/b/gamecenter@main/jwks");
        expect(backendUrl("github.com/voxmate/voxlets/chat", "health", "beta"))
            .toBe("https://platform.voxmate.com/b/chat@beta/health");
    });
});

describe("useBackend", () => {
    test("dispatches POST envelope to platform backend URL and surfaces BackendCallError", async () => {
        abstract class TestBackend {
            abstract ping(input: {n: number}): Promise<{ok: boolean}>;
        }
        const client = useBackend<typeof TestBackend>();
        expect(await client.ping({n: 1})).toEqual({ok: true});
        expect(hoisted.requests[0].url).toBe("https://platform.voxmate.com/b/tictactoe@main");
        expect(JSON.parse(hoisted.requests[0].body)).toEqual({action: "ping", input: {n: 1}});

        hoisted.setNextResponse({
            ok: false,
            code: 403,
            content: JSON.stringify({error: "denied"}),
            isValidJson: true,
        });
        await expect(client.ping({n: 2})).rejects.toEqual(new BackendCallError(403, "denied"));
    });

    abstract class ForumBackend {
        abstract getFeed(input: {}): Promise<{ok: boolean}>;
        abstract post(input: {text: string}): Promise<{ok: boolean}>;
        readonly limit = 10;
    }

    test("marks only the named reads as safe to repeat", async () => {
        const forum = useBackend<typeof ForumBackend>({reads: ["getFeed"], branch: "beta"});
        await forum.getFeed({});
        await forum.post({text: "hi"});
        await useBackend<typeof ForumBackend>().getFeed({});
        expect(hoisted.requests.map(({url, safeToRepeat}) => [url.split("@")[1], safeToRepeat]))
            .toEqual([["beta", true], ["beta", false], ["main", false]]);
    });

    test("names only actions the backend has", () => {
        // @ts-expect-error
        useBackend<typeof ForumBackend>({reads: ["getFed"]});
        // @ts-expect-error
        useBackend<typeof ForumBackend>({reads: ["limit"]});
        // @ts-expect-error
        useBackend<typeof ForumBackend>({reads: "getFeed"});
    });

    test("tells a call without an answer from every other failure", async () => {
        const forum = useBackend<typeof ForumBackend>();
        for (const reason of ["timeout", "connection error"]) {
            hoisted.rejectWith(reason);
            const failure = await forum.post({text: "hi"}).catch((e: unknown) => e);
            expect(failure).toEqual(new BackendCallError(0, "no answer from the server"));
            expect([failure, reason].map(isUnanswered)).toEqual([true, true]);
        }
        for (const other of ["cancelled", "invalid url", new Error("timeout"), {name: "PermissionDeniedError"}, new BackendCallError(503, "busy")]) {
            hoisted.rejectWith(other);
            await expect(forum.post({text: "hi"})).rejects.toBe(other);
            expect(isUnanswered(other)).toBe(false);
        }
    });
});
