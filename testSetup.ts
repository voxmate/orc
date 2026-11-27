import {afterAll, afterEach, beforeAll, beforeEach, vi} from "vitest";
import {flushMicrotasks} from "./testHelpers";

const unhandledRejections: unknown[] = [];

function formatRejection(reason: unknown): string {
    if (reason instanceof Error)
        return `${reason.name}: ${reason.message}`;
    if (typeof reason === "symbol")
        return reason.toString();
    if (reason && typeof reason === "object") {
        const ctor = (reason as {constructor?: {name?: string}}).constructor?.name;
        if (ctor && ctor !== "Object") {
            const value = (reason as {value?: unknown}).value;
            return value !== undefined ? `${ctor}(value=${String(value)})` : ctor;
        }
        try {
            return JSON.stringify(reason);
        } catch {
            return String(reason);
        }
    }
    return String(reason);
}

function onUnhandledRejection(reason: unknown): void {
    unhandledRejections.push(reason);
}

beforeAll(() => {
    process.on("unhandledRejection", onUnhandledRejection);
});

afterAll(() => {
    process.off("unhandledRejection", onUnhandledRejection);
});

beforeEach(() => {
    unhandledRejections.length = 0;
});

afterEach(async () => {
    const errors: string[] = [];

    // Let microtask-scheduled teardown (e.g. Activity.onEnd handlers) complete
    // before inspecting remaining fake timers.
    await flushMicrotasks(4);

    if (vi.isFakeTimers()) {
        const leakedTimers = vi.getTimerCount();
        vi.clearAllTimers();
        vi.useRealTimers();
        if (leakedTimers > 0)
            errors.push(`Leaked ${leakedTimers} pending fake timer(s) at end of test`);
    }

    // Yield one macrotask tick with real timers active so Node's unhandledRejection
    // detector flushes any rejection left unobserved by the test.
    await new Promise<void>(resolve => setImmediate(resolve));

    if (unhandledRejections.length > 0) {
        const formatted = unhandledRejections.map(formatRejection).join("; ");
        unhandledRejections.length = 0;
        errors.push(`Unexpected unhandledRejection(s) during test: ${formatted}`);
    }

    if (errors.length > 0)
        throw new Error(errors.join("\n"));
});
