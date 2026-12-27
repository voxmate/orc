import {beforeEach, describe, expect, test, vi} from "vitest";
import {Gesture, type UserInput} from "@voxmate/voxmate";
import {HALT_SENTINEL, INPUT_REPLAY_TTL_MS, InputChannel} from "./InputChannel";
import {flushMicrotasks} from "./testHelpers";

function nextOf(ch: InputChannel): Promise<UserInput> {
    return ch.claim().promise;
}

function mk(seq: number, kind: UserInput["kind"] = "gesture", origin: number = Date.now()): UserInput {
    return {sequence: seq, isInterrupt: false, kind, origin} as unknown as UserInput;
}

function swipe(seq: number, gesture: Gesture): UserInput {
    return {...mk(seq), gesture} as UserInput;
}

function track<T>(promise: Promise<T>): { value?: T; reason?: unknown; done: boolean } {
    const state: { value?: T; reason?: unknown; done: boolean } = {done: false};
    promise.then(
        v => {
            state.value = v;
            state.done = true;
        },
        r => {
            state.reason = r;
            state.done = true;
        }
    );
    return state;
}

function drain(ch: InputChannel): UserInput[] {
    const taken: UserInput[] = [];
    for (let claim = ch.claim(); claim.held; claim = ch.claim()) {
        taken.push(claim.held);
        claim.commit();
    }
    return taken;
}

describe("rendezvous (last-consumer-wins)", () => {

    test("a waiting consumer receives the next input", async () => {
        const ch = new InputChannel();
        const awaiter = track(nextOf(ch));
        const ui = mk(1);

        expect(ch.input(ui)).toBe(true);
        await flushMicrotasks();

        expect(awaiter.value).toBe(ui);
    });

    test("a fresh next() orphans the previous awaiter; input goes to the newest", async () => {
        const ch = new InputChannel();
        const orphaned = track(nextOf(ch));
        const current = track(nextOf(ch));
        const ui = mk(1);

        ch.input(ui);
        await flushMicrotasks();

        expect(current.value).toBe(ui);
        expect(orphaned.done).toBe(false);
    });

    test("input with no awaiter is buffered and reported delivered", async () => {
        const ch = new InputChannel();
        const ui = mk(1);

        expect(ch.input(ui)).toBe(true);

        const replay = track(nextOf(ch));
        await flushMicrotasks();
        expect(replay.value).toBe(ui);
    });

    test("the buffer is depth-1, latest-wins", async () => {
        const ch = new InputChannel();
        ch.input(mk(1));
        const latest = mk(2);
        ch.input(latest);

        const first = track(nextOf(ch));
        await flushMicrotasks();
        expect(first.value).toBe(latest);

        const second = track(nextOf(ch));
        await flushMicrotasks();
        expect(second.done).toBe(false);
    });
});

describe("typed letters", () => {

    test("none is lost while nobody is listening, and they come out in the order they were typed", () => {
        const ch = new InputChannel();
        const letters = [1, 2, 3].map(seq => mk(seq, "keyPress"));
        letters.forEach(ui => ch.input(ui));

        expect(drain(ch)).toEqual(letters);
    });

    test("one that is handed back goes in front of those typed after it", () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const letters = [1, 2, 3].map(seq => mk(seq, "keyPress"));
        letters.forEach(ui => ch.input(ui));
        claim.abandon();

        expect(drain(ch)).toEqual(letters);
    });

    test("one that waits goes before one that interrupts a sentence", () => {
        const ch = new InputChannel();
        const [waiting, interrupting, later] = [1, 2, 3].map(seq => mk(seq, "keyPress"));
        ch.input(waiting);
        ch.input(later);

        expect(ch.takeEarliest(interrupting)).toBe(waiting);
        expect(drain(ch)).toEqual([interrupting, later]);
    });

    test("a swipe that interrupts a sentence goes before the swipe after it", () => {
        const ch = new InputChannel();
        const [interrupting, later] = [mk(1), mk(2)];
        ch.input(later);

        expect(ch.takeEarliest(interrupting)).toBe(interrupting);
        expect(drain(ch)).toEqual([later]);
    });

    test("a swipe replaces the swipe before it", () => {
        const ch = new InputChannel();
        const [letter, replaced, latest] = [mk(1, "keyPress"), mk(2), mk(3)];
        [letter, replaced, latest].forEach(ui => ch.input(ui));

        expect(drain(ch)).toEqual([letter, latest]);
    });

    test("every move on the way to the place where letters are typed counts", () => {
        const ch = new InputChannel();
        const inputs = [mk(1, "keyPress"), swipe(2, Gesture.Down), swipe(3, Gesture.Down), swipe(4, Gesture.Right), mk(5, "keyPress")];
        inputs.forEach(ui => ch.input(ui));

        expect(drain(ch)).toEqual(inputs);
    });

    for (const [what, gesture] of [["taps", Gesture.DoubleTap], ["swipes to the right", Gesture.Right]] as const)
        test(`impatient ${what} count once, also with a letter after them`, () => {
            const ch = new InputChannel();
            const [first, second, latest, letter] = [swipe(1, gesture), swipe(2, gesture), swipe(3, gesture), mk(4, "keyPress")];
            [first, second, latest, letter].forEach(ui => ch.input(ui));

            expect(drain(ch)).toEqual([latest, letter]);
        });

    test("what was meant for the voxlet that has just closed is dropped", () => {
        const ch = new InputChannel();
        const inputs = [1, 2, 3].map(seq => mk(seq, "keyPress"));
        inputs.forEach(ui => ch.input(ui));
        ch.dropQueuedBefore(3);

        expect(drain(ch)).toEqual([inputs[2]]);
    });
});

describe("letters typed before the activity opened", () => {

    beforeEach(() => vi.useFakeTimers());

    test("never go stale where text is typed, but a tap before them does", async () => {
        vi.useFakeTimers();
        try {
            const ch = new InputChannel();
            ch.keepLetters();
            ch.open();
            const letters = [mk(2, "keyPress"), mk(3, "keyPress")];
            for (const ui of [swipe(1, Gesture.DoubleTap), ...letters])
                ch.input(ui);
            vi.advanceTimersByTime(60 * INPUT_REPLAY_TTL_MS);

            expect([await nextOf(ch), await nextOf(ch)]).toEqual(letters);
        } finally {
            vi.useRealTimers();
        }
    });

    test("never go stale where text is typed, and neither do the moves between them, each of which counts", () => {
        const ch = new InputChannel();
        ch.keepLetters();
        ch.open();
        const inputs = [swipe(1, Gesture.Down), swipe(2, Gesture.Down), swipe(3, Gesture.Up)];
        inputs.forEach(ui => ch.input(ui));
        vi.advanceTimersByTime(60 * INPUT_REPLAY_TTL_MS);

        expect(drain(ch)).toEqual(inputs);
    });

    test("keep a tap that sends them, also with a swipe to the next field after it", () => {
        const ch = new InputChannel();
        ch.keepLetters();
        const [letter, impatient, tap, down, next] = [
            mk(1, "keyPress"), swipe(2, Gesture.DoubleTap), swipe(3, Gesture.DoubleTap), swipe(4, Gesture.Down), mk(5, "keyPress")
        ];
        [letter, impatient, tap, down, next].forEach(ui => ch.input(ui));

        expect(drain(ch)).toEqual([letter, tap, down, next]);
    });

    test("keep a tap that comes after them, until nobody has taken anything for a while", () => {
        const ch = new InputChannel();
        ch.keepLetters();
        ch.open();
        const [letter, tap] = [mk(1, "keyPress"), swipe(2, Gesture.DoubleTap)];
        ch.input(letter);
        ch.input(tap);
        vi.advanceTimersByTime(60 * INPUT_REPLAY_TTL_MS);
        expect(ch.takeQueued()).toBe(letter);
        vi.advanceTimersByTime(INPUT_REPLAY_TTL_MS - 1);
        expect(ch.takeQueued()).toBe(tap);

        ch.input(swipe(3, Gesture.DoubleTap));
        vi.advanceTimersByTime(INPUT_REPLAY_TTL_MS);
        expect(ch.takeQueued()).toBeNull();
    });

    test("and a tap wait until it opens where text is typed, and the tap goes stale only after that", () => {
        const ch = new InputChannel();
        ch.keepLetters();
        const taps = [1, 2].map(sequence => swipe(sequence, Gesture.DoubleTap));
        ch.input(taps[0]);
        vi.advanceTimersByTime(60 * INPUT_REPLAY_TTL_MS);
        ch.open();
        vi.advanceTimersByTime(INPUT_REPLAY_TTL_MS - 1);
        expect(ch.takeQueued()).toBe(taps[0]);

        ch.input(taps[1]);
        vi.advanceTimersByTime(INPUT_REPLAY_TTL_MS);
        expect(ch.takeQueued()).toBeNull();
    });

    test("wait until it opens, and go stale only after that", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const [letter, swipe] = [mk(1, "keyPress"), mk(2)];
        ch.input(letter);
        ch.input(swipe);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS * 10);
        ch.open();
        vi.setSystemTime(INPUT_REPLAY_TTL_MS * 11 - 1);
        const claim = ch.claim();
        expect(claim.held).toBe(letter);
        claim.abandon();

        vi.setSystemTime(INPUT_REPLAY_TTL_MS * 11);
        expect(ch.claim().held).toBeNull();
    });
});

describe("buffer freshness TTL", () => {

    beforeEach(() => vi.useFakeTimers());

    test("a buffered input replays when consumed within the TTL", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1);
        ch.input(ui);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS - 1);
        const replay = track(nextOf(ch));
        await flushMicrotasks();
        expect(replay.value).toBe(ui);
    });

    test("a buffered input is dropped once the TTL has elapsed", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.input(mk(1));

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        const stale = track(nextOf(ch));
        await flushMicrotasks();
        expect(stale.done).toBe(false);

        const fresh = mk(2);
        ch.input(fresh);
        await flushMicrotasks();
        expect(stale.value).toBe(fresh);
    });

    test("consuming a stale buffer clears it", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.input(mk(1));

        vi.setSystemTime(INPUT_REPLAY_TTL_MS + 1000);
        track(nextOf(ch));
        await flushMicrotasks();

        vi.setSystemTime(INPUT_REPLAY_TTL_MS + 1000);
        const again = track(nextOf(ch));
        await flushMicrotasks();
        expect(again.done).toBe(false);
    });
});

describe("claim lifecycle", () => {

    test("abandoning the live claim frees the channel", async () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const tracked = track(claim.promise);

        claim.abandon();
        const ui = mk(1);
        expect(ch.input(ui)).toBe(true);
        await flushMicrotasks();

        expect(tracked.done).toBe(false);

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.value).toBe(ui);
    });

    test("abandoning an older claim leaves the newest one arming the channel", async () => {
        const ch = new InputChannel();
        const stale = ch.claim();
        const current = track(ch.claim().promise);

        stale.abandon();
        const ui = mk(1);
        ch.input(ui);
        await flushMicrotasks();

        expect(current.value).toBe(ui);
    });

    test("a claim owns what it was handed until it commits", async () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const ui = mk(1);

        ch.input(ui);
        await flushMicrotasks();

        expect(claim.held).toBe(ui);
        claim.commit();
        expect(claim.held).toBeNull();

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.done).toBe(false);
    });

    test("abandoning a claim that was handed an input returns it to the channel", async () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const ui = mk(1);

        ch.input(ui);
        await flushMicrotasks();
        claim.abandon();

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.value).toBe(ui);
    });

    test("an abandoned input yields to a newer one that landed while it was claimed", async () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const older = mk(1, "gesture", Date.now() - 100);
        const newer = mk(2, "gesture", Date.now());

        ch.input(older);
        ch.input(newer);
        await flushMicrotasks();

        expect(claim.held).toBe(older);
        claim.abandon();

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.value).toBe(newer);
    });

    test("a full claim does not take a second input", async () => {
        const ch = new InputChannel();
        const claim = ch.claim();
        const first = mk(1);
        const second = mk(2);

        ch.input(first);
        ch.input(second);
        await flushMicrotasks();

        expect(claim.held).toBe(first);
        claim.commit();

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.value).toBe(second);
    });

    test("closing the newest claim hands the channel back to the one underneath", async () => {
        const ch = new InputChannel();
        const outer = track(ch.claim().promise);
        const inner = ch.claim();

        inner.abandon();
        const ui = mk(1);
        ch.input(ui);
        await flushMicrotasks();

        expect(outer.value).toBe(ui);
    });
});

describe("taps (LIFO claiming)", () => {

    test("a matching tap claims the input; nothing reaches the awaiter or buffer", async () => {
        const ch = new InputChannel();
        const awaiter = track(nextOf(ch));
        const claimed: UserInput[] = [];
        ch.tap(() => true, ui => claimed.push(ui));

        const ui = mk(1);
        expect(ch.input(ui)).toBe(true);
        await flushMicrotasks();

        expect(claimed).toEqual([ui]);
        expect(awaiter.done).toBe(false);

        const next = track(nextOf(ch));
        await flushMicrotasks();
        expect(next.done).toBe(false);
    });

    test("the last-registered matching tap wins (LIFO)", () => {
        const ch = new InputChannel();
        const order: string[] = [];
        ch.tap(() => true, () => order.push("first"));
        ch.tap(() => true, () => order.push("second"));

        ch.input(mk(1));

        expect(order).toEqual(["second"]);
    });

    test("a non-matching tap is skipped; input flows to the rendezvous", async () => {
        const ch = new InputChannel();
        const awaiter = track(nextOf(ch));
        const claimed: UserInput[] = [];
        ch.tap(ui => ui.kind === "keyPress", ui => claimed.push(ui));

        const gesture = mk(1, "gesture");
        ch.input(gesture);
        await flushMicrotasks();

        expect(claimed).toEqual([]);
        expect(awaiter.value).toBe(gesture);
    });

    test("deregistering a tap restores flow to the rendezvous", async () => {
        const ch = new InputChannel();
        const claimed: UserInput[] = [];
        const untap = ch.tap(() => true, ui => claimed.push(ui));

        ch.input(mk(1));
        untap();

        const awaiter = track(nextOf(ch));
        const ui = mk(2);
        ch.input(ui);
        await flushMicrotasks();

        expect(claimed).toHaveLength(1);
        expect(awaiter.value).toBe(ui);
    });
});

describe("observers (non-claiming)", () => {

    test("an observer sees the input without claiming it", async () => {
        const ch = new InputChannel();
        const seen: UserInput[] = [];
        ch.observe(ui => seen.push(ui));
        const awaiter = track(nextOf(ch));

        const ui = mk(1);
        ch.input(ui);
        await flushMicrotasks();

        expect(seen).toEqual([ui]);
        expect(awaiter.value).toBe(ui);
    });

    test("all observers fire, and fire even when a tap claims the input", () => {
        const ch = new InputChannel();
        const seen: string[] = [];
        ch.observe(() => seen.push("a"));
        ch.observe(() => seen.push("b"));
        ch.tap(() => true, () => void 0);

        ch.input(mk(1));

        expect(seen).toEqual(["a", "b"]);
    });

    test("a deregistered observer stops firing", () => {
        const ch = new InputChannel();
        let count = 0;
        const unobserve = ch.observe(() => count++);

        ch.input(mk(1));
        unobserve();
        ch.input(mk(2));

        expect(count).toBe(1);
    });
});

describe("dispose", () => {

    test("a live awaiter rejects with HALT on dispose", async () => {
        const ch = new InputChannel();
        const awaiter = track(nextOf(ch));

        ch.dispose();
        await flushMicrotasks();

        expect(awaiter.reason).toBe(HALT_SENTINEL);
    });

    test("next() on a disposed channel rejects with HALT", async () => {
        const ch = new InputChannel();
        ch.dispose();

        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.reason).toBe(HALT_SENTINEL);
    });

    test("input() on a disposed channel is dropped and reported undelivered", () => {
        const ch = new InputChannel();
        ch.dispose();

        expect(ch.input(mk(1))).toBe(false);
    });

    test("dispose clears taps and observers", () => {
        const ch = new InputChannel();
        let tapped = 0;
        let observed = 0;
        ch.tap(() => true, () => tapped++);
        ch.observe(() => observed++);

        ch.dispose();
        ch.input(mk(1));

        expect(tapped).toBe(0);
        expect(observed).toBe(0);
    });

    test("input arriving after dispose is not claimed by the halted awaiter", async () => {
        const ch = new InputChannel();
        const awaiter = track(nextOf(ch));

        ch.dispose();
        await flushMicrotasks();
        expect(awaiter.reason).toBe(HALT_SENTINEL);

        const ui = mk(1);
        expect(ch.input(ui)).toBe(false);
        expect(awaiter.value).toBeUndefined();
    });

    test("dispose clears a buffered input", async () => {
        const ch = new InputChannel();
        ch.input(mk(1));
        ch.dispose();

        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.value).toBeUndefined();
        expect(awaiter.reason).toBe(HALT_SENTINEL);
    });
});

describe("queue (input nobody was listening for)", () => {

    test("queue holds an input for the next consumer", async () => {
        const ch = new InputChannel();
        const ui = mk(1);
        ch.queue(ui);

        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.value).toBe(ui);
    });

    test("queue on a disposed channel is a no-op", async () => {
        const ch = new InputChannel();
        ch.dispose();
        ch.queue(mk(1));

        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.reason).toBe(HALT_SENTINEL);
    });

    test("a buffered input goes stale under the same TTL", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.queue(mk(1));

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        const stale = track(nextOf(ch));
        await flushMicrotasks();
        expect(stale.done).toBe(false);
    });
});

describe("single-origin freshness (windows don't compose)", () => {

    beforeEach(() => vi.useFakeTimers());

    test("freshness is measured from the input's ingestion origin, not its channel arrival", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);

        vi.setSystemTime(700);
        ch.input(ui);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        const stale = track(nextOf(ch));
        await flushMicrotasks();
        expect(stale.done).toBe(false);
    });

    test("re-buffering does not restamp — the window keeps counting from the origin", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);
        ch.input(ui);

        vi.setSystemTime(1000);
        ch.queue(ui);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        const stale = track(nextOf(ch));
        await flushMicrotasks();
        expect(stale.done).toBe(false);
    });

    test("an input whose origin is already past the TTL is dropped even when freshly buffered", async () => {
        vi.setSystemTime(INPUT_REPLAY_TTL_MS + 500);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);
        ch.input(ui);

        const stale = track(nextOf(ch));
        await flushMicrotasks();
        expect(stale.done).toBe(false);
    });

    test("an input still within its origin window replays after re-buffering", async () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);
        ch.input(ui);

        vi.setSystemTime(500);
        ch.queue(ui);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS - 1);
        const replay = track(nextOf(ch));
        await flushMicrotasks();
        expect(replay.value).toBe(ui);
    });
});

describe("carried lane (Activity.getInterrupt)", () => {

    beforeEach(() => vi.useFakeTimers());

    test("returns a carried input inside the window and consumes it", () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);
        ch.carry(ui);

        vi.setSystemTime(INPUT_REPLAY_TTL_MS - 1);
        expect(ch.takeCarried()).toBe(ui);
        expect(ch.takeCarried()).toBeNull();
    });

    test("drops a carried input older than the window instead of replaying it", () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.carry(mk(1, "gesture", 0));

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        expect(ch.takeCarried()).toBeNull();
    });

    test("a stale carried input is cleared, not left for the next reader", () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.carry(mk(1, "gesture", 0));

        vi.setSystemTime(INPUT_REPLAY_TTL_MS + 5000);
        expect(ch.takeCarried()).toBeNull();

        vi.setSystemTime(INPUT_REPLAY_TTL_MS + 5001);
        expect(ch.takeCarried()).toBeNull();
    });

    test("carrying a taken input forward does not restamp it", () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        ch.carry(mk(1, "gesture", 0));

        vi.setSystemTime(1000);
        ch.carry(ch.takeCarried());

        vi.setSystemTime(INPUT_REPLAY_TTL_MS);
        expect(ch.takeCarried()).toBeNull();
    });

    test("carrying null leaves whatever is already held alone", () => {
        vi.setSystemTime(0);
        const ch = new InputChannel();
        const ui = mk(1, "gesture", 0);
        ch.carry(ui);
        ch.carry(null);

        expect(ch.takeCarried()).toBe(ui);
    });
});

describe("lane separation", () => {

    test("input nobody was waiting for is not carried", () => {
        const ch = new InputChannel();
        ch.input(mk(1));

        expect(ch.takeCarried()).toBeNull();
    });

    test("a carried input is not handed to the next awaiter", async () => {
        const ch = new InputChannel();
        ch.carry(mk(1));

        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.done).toBe(false);
    });

    test("both lanes can hold at once and each is delivered to its own reader", async () => {
        const ch = new InputChannel();
        const carried = mk(1);
        const queued = mk(2);
        ch.carry(carried);
        ch.queue(queued);

        expect(ch.takeCarried()).toBe(carried);
        const awaiter = track(nextOf(ch));
        await flushMicrotasks();
        expect(awaiter.value).toBe(queued);
    });

    test("dispose clears both lanes", () => {
        const ch = new InputChannel();
        ch.carry(mk(1));
        ch.queue(mk(2));
        ch.dispose();

        expect(ch.takeCarried()).toBeNull();
    });
});
