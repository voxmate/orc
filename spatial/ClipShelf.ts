import voxmate, {IWorldClip} from "@voxmate/voxmate";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";
import {ControllablePromise} from "@voxmate/voxmate/utility/common";

// The phone downloads no more than three files at once either.
const AT_ONCE = 3;

export interface IClipRequest {
    asset: string;
    live?: () => Promise<IWorldClip | null>; // makes a clip to use in place of the file, or null if the file has to do
}

type Slot = {
    readonly asset: string;
    readonly owners: Set<string>;
    readonly arrival: ControllablePromise<void>;
    live: IClipRequest["live"]; // until it has been tried in vain
    clip: IWorldClip | null;
    awaited: boolean;           // the player is waiting for it
};

// The clips that are loaded, and for whom. A clip stays as long as somebody owns it.
export class ClipShelf {

    private readonly slots = new Map<string, Slot>(); // by asset. One that failed to load has none
    private readonly queue: Slot[] = [];
    private loading = 0;

    constructor(private readonly unload: (clip: IWorldClip) => void) {
    }

    clip(asset: string): IWorldClip {
        const clip = this.slots.get(asset)?.clip;
        if (!clip)
            throw new Error(`'${asset}' is not loaded`);
        return clip;
    }

    // Rejects as soon as one of them cannot be had, while the others go on loading. Calling it again
    // loads what is still missing. With `awaited` they go first, and the phone may play its loading sound.
    async load(owner: string, requests: IClipRequest[], awaited: boolean): Promise<void> {
        const missing = requests.map(request => this.claim(owner, request)).filter(slot => !slot.clip);
        if (awaited)
            missing.forEach(slot => this.hurry(slot));
        this.startNext();

        try {
            await Promise.all(missing.map(slot => slot.arrival));
        } catch (reason) {
            const dropped = missing.every(slot => !slot.owners.has(owner));
            if (!dropped)
                throw reason;
        }
    }

    drop(owner: string) {
        for (const slot of [...this.slots.values()])
            if (slot.owners.delete(owner) && slot.owners.size === 0)
                this.release(slot);
    }

    clear() {
        for (const slot of [...this.slots.values()]) {
            slot.owners.clear();
            this.release(slot);
        }
    }

    private claim(owner: string, {asset, live}: IClipRequest): Slot {
        let slot = this.slots.get(asset);
        if (!slot) {
            slot = {asset, live, owners: new Set(), arrival: new ControllablePromise(), clip: null, awaited: false};
            this.slots.set(asset, slot);
            this.queue.push(slot);
        }
        slot.owners.add(owner);
        return slot;
    }

    private release(slot: Slot) {
        if (slot.clip) {
            this.slots.delete(slot.asset);
            this.unload(slot.clip);
        } else if (this.queue.includes(slot)) {
            this.slots.delete(slot.asset);
            removeArrayElement(this.queue, slot);
            slot.arrival.resolve();
        } // or else it is on its way, and is released when it arrives
    }

    // Its file may be on its way without a sound already, and asking once more is what makes the wait heard.
    private hurry(slot: Slot) {
        slot.awaited = true;
        if (!slot.live)
            this.ensure(slot).catch(reason => this.refuseInLine(slot, reason));
    }

    private refuseInLine(slot: Slot, reason: unknown) {
        if (!this.queue.includes(slot))
            return;
        removeArrayElement(this.queue, slot);
        this.slots.delete(slot.asset);
        slot.arrival.reject(reason);
    }

    private startNext() {
        while (this.loading < AT_ONCE && this.queue.length > 0) {
            const index = Math.max(0, this.queue.findIndex(slot => slot.awaited));
            void this.bring(this.queue.splice(index, 1)[0]);
        }
    }

    private async bring(slot: Slot): Promise<void> {
        ++this.loading;
        try {
            slot.clip = await this.fetch(slot);
            if (slot.owners.size === 0)
                this.release(slot);
            slot.arrival.resolve();
        } catch (reason) {
            this.slots.delete(slot.asset);
            slot.arrival.reject(reason);
        }
        --this.loading;
        this.startNext();
    }

    private async fetch(slot: Slot): Promise<IWorldClip> {
        const live = slot.live && await slot.live();
        if (live)
            return live;

        slot.live = undefined;
        await this.ensure(slot);
        return voxmate.world.loadClip("~" + slot.asset);
    }

    private ensure({asset, awaited}: Slot): Promise<void> {
        return awaited ? voxmate.assets.ensure(asset) : voxmate.assets.ensure(asset, {loadingSound: false});
    }
}
