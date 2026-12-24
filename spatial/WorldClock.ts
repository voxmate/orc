import voxmate, {DeregisterFunction} from "@voxmate/voxmate";
import {removeArrayElement} from "@voxmate/voxmate/utility/array";

export class WorldClock {

    private readonly handlers: (() => void)[] = [];
    private holds = 0;

    // World time at the last hold or skip, and the scene time from which it runs on.
    private reached = 0;
    private runsFrom: number;

    constructor(private readonly sceneTime: () => number = () => voxmate.world.getSceneTime()) {
        this.runsFrom = sceneTime();
    }

    get held(): boolean {
        return this.holds > 0;
    }

    now(): number {
        return this.held ? this.reached : this.reached + this.sceneTime() - this.runsFrom;
    }

    hold(): DeregisterFunction {
        this.reached = this.now();
        if (++this.holds === 1)
            this.changed();

        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            this.runsFrom = this.sceneTime();
            if (--this.holds === 0)
                this.changed();
        };
    }

    // A time that has already passed changes nothing.
    skipTo(worldMs: number): void {
        if (worldMs <= this.now())
            return;
        this.reached = worldMs;
        this.runsFrom = this.sceneTime();
        this.changed();
    }

    onChange(handler: () => void): DeregisterFunction {
        this.handlers.push(handler);
        return () => void removeArrayElement(this.handlers, handler);
    }

    private changed() {
        for (const handler of [...this.handlers])
            handler();
    }
}
