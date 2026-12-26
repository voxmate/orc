import {
    DeregisterFunction,
    IWorldClip,
    IWorldHearing,
    IWorldMoveResult,
    IWorldObject,
    IWorldPoint,
    IWorldSourceOptions,
    IWorldSourceResult,
    WorldEvent,
    WorldMaterial
} from "@voxmate/voxmate";
import {crossingOf, isInside, lineBetween} from "./geometry";
import {Segment} from "./types";

// A stand-in for `voxmate.world` that records every call and follows vitest's fake clock. Walls muffle
// but do not stop anyone, and nobody enters an area by walking, only when they are placed in it: a test
// says so with `emit`, or ends a walk with `finishWalk`.

type Call = { name: string, args: any[] };

type Move = {
    path: IWorldPoint[];
    speed: number;
    keepFacing: boolean;
    turned?: { leg: number, facing: number }; // by setObject, until the way itself turns
    startedAt: number;
    timer?: ReturnType<typeof setTimeout>;
    resolve: (result: IWorldMoveResult) => void;
};

type FakeObject = { x: number, y: number, facing: number, pausedAt: number | null, solid: boolean, move: Move | null };

type FakeSource = {
    clipId: number;
    options: IWorldSourceOptions;
    volume: number;
    playing: boolean;
    held: boolean;          // paused by itself
    positionMs: number;
    startedAt: number;
    timer?: ReturnType<typeof setTimeout>;
    resolve: ((result: IWorldSourceResult) => void) | null;
};

const TRANSMISSION: { [material in WorldMaterial]: number } = {
    curtain: 0.78, glass: 0.55, wood: 0.45, brick: 0.2, concrete: 0.12
};

export class FakeWorld {

    readonly calls: Call[] = [];
    readonly walls = new Map<string, { line: Segment, material: WorldMaterial, enabled: boolean, solid: boolean }>();
    readonly areas = new Map<string, { corners: IWorldPoint[] }>();
    readonly objects = new Map<string, FakeObject>();
    readonly sources = new Map<string, FakeSource>();
    readonly clips = new Map<number, { asset: string, durationMs: number }>();

    ducking = 1;
    renderer: "full" | "simple" = "full";
    durationOf: (asset: string) => number = () => 1000;
    // Set to make loadClip reject, for example with "offline".
    failureOf: (asset: string) => string | null = () => null;
    // 48 kHz, 16 bits, as in the engine.
    readonly limitMs = 64 * 1024 * 1024 / 96;

    private readonly epoch = Date.now();
    private readonly handlers: ((event: WorldEvent) => void)[] = [];
    private listener: string | null = null;
    private nextClip = 1;

    constructor() {
        return new Proxy(this, {
            get: (target: any, name) => {
                const value = target[name];
                if (typeof value !== "function" || !ENGINE_CALLS.has(name as string))
                    return typeof value === "function" ? value.bind(target) : value;
                return (...args: any[]) => {
                    target.calls.push({name: name as string, args});
                    return value.apply(target, args);
                };
            }
        });
    }

    // region For tests

    called(name: string): any[][] {
        return this.calls.filter(call => call.name === name).map(call => call.args);
    }

    forget() {
        this.calls.length = 0;
    }

    emit(event: WorldEvent) {
        for (const handler of [...this.handlers])
            handler(event);
    }

    finishWalk(id: string, result: IWorldMoveResult) {
        this.endMove(this.objects.get(id)!, result);
    }

    // Puts an object somewhere without a call from the code under test.
    put(id: string, x: number, y: number, facing?: number) {
        const object = this.objects.get(id)!;
        Object.assign(object, {x, y}, facing === undefined ? {} : {facing});
    }

    isPlaying(id: string): boolean {
        const source = this.sources.get(id);
        return !!source && source.playing && !this.isHeld(source);
    }

    // The assets of the clips that are loaded.
    get loaded(): string[] {
        return [...this.clips.values()].map(clip => clip.asset);
    }

    get loadedMs(): number {
        return [...this.clips.values()].reduce((sum, clip) => sum + clip.durationMs, 0);
    }

    // For synthesize(), which registers its samples as a clip.
    addClip(name: string, durationMs: number): IWorldClip {
        if (this.loadedMs + durationMs > this.limitMs)
            throw new Error("all loaded clips together can take up 64 MB");
        const clipId = this.nextClip++;
        this.clips.set(clipId, {asset: name, durationMs});
        return {clipId, durationMs};
    }

    // endregion

    // region The engine's calls

    getSceneTime(): number {
        return Date.now() - this.epoch;
    }

    addWall(id: string, x1: number, y1: number, x2: number, y2: number, material: WorldMaterial, options: { solid?: boolean } = {}) {
        this.walls.set(id, {line: [x1, y1, x2, y2], material, enabled: true, solid: options.solid ?? true});
    }

    setWallEnabled(id: string, enabled: boolean) {
        this.walls.get(id)!.enabled = enabled;
    }

    removeWall(id: string): boolean {
        return this.walls.delete(id);
    }

    setRoomZone(id: string, x1: number, y1: number, x2: number, y2: number) {
        this.areas.set(id, {corners: [{x: x1, y: y1}, {x: x2, y: y1}, {x: x2, y: y2}, {x: x1, y: y2}]});
    }

    setArea(id: string, corners: IWorldPoint[]) {
        this.areas.set(id, {corners});
    }

    clearScene() {
        for (const id of [...this.objects.keys()])
            this.removeObject(id);
        for (const id of [...this.sources.keys()])
            this.disposeSource(id);
        this.walls.clear();
        this.areas.clear();
    }

    attachListener(id: string) {
        if (!this.objects.has(id))
            throw new Error(`no object '${id}'`);
        this.listener = id;
    }

    createObject(id: string, options: any = {}) {
        if (this.objects.has(id))
            throw new Error(`object '${id}' exists already`);
        const at = {x: options.x ?? 0, y: options.y ?? 0};
        this.objects.set(id, {
            ...at, facing: options.facing ?? 0, solid: options.solid ?? true, pausedAt: null, move: null
        });
        this.tellOfAreas(id, () => false, at);
    }

    setObject(id: string, to: { x?: number, y?: number, facing?: number }) {
        const object = this.objects.get(id)!;
        const {move} = object;
        const before = this.positionOf(object);
        if (to.x !== undefined || to.y !== undefined)
            this.endMove(object, {reason: "stopped"});
        else if (move && to.facing !== undefined)
            move.turned = {leg: this.whereOn(object, move).leg, facing: to.facing};
        Object.assign(object, to);
        this.tellOfAreas(id, area => isInside(before, area), {...before, ...to});
    }

    moveObject(id: string, path: IWorldPoint[], options: any): Promise<IWorldMoveResult> {
        if (path.length < 1 || path.length > 64)
            throw new Error("a path has 1 to 64 points");
        const object = this.objects.get(id)!;
        this.endMove(object, {reason: "stopped"});
        const at = {x: object.x, y: object.y};
        const length = lengthOf([at, ...path]);
        const speed = options.speed ?? length / options.durationMs * 1000;
        return this.startMove(object, {path: [at, ...path], speed, keepFacing: !!options.keepFacing}, length / speed * 1000);
    }

    walkObject(id: string, options: { heading: number, speed: number, keepFacing?: boolean }): Promise<IWorldMoveResult> {
        const object = this.objects.get(id)!;
        this.endMove(object, {reason: "stopped"});
        const angle = options.heading * Math.PI / 180;
        const far = {x: object.x + Math.sin(angle) * 1e5, y: object.y + Math.cos(angle) * 1e5};
        if (!options.keepFacing)
            object.facing = options.heading;
        return this.startMove(object, {path: [{x: object.x, y: object.y}, far], speed: options.speed, keepFacing: true}, null);
    }

    stopObject(id: string) {
        this.endMove(this.objects.get(id)!, {reason: "stopped"});
    }

    pauseObject(id: string) {
        const object = this.objects.get(id)!;
        if (object.pausedAt !== null)
            return;
        object.pausedAt = Date.now();
        if (object.move?.timer)
            clearTimeout(object.move.timer);
        this.eachSourceOf(id, source => this.haltClock(source));
    }

    resumeObject(id: string) {
        const object = this.objects.get(id)!;
        if (object.pausedAt === null)
            return;
        const heldMs = Date.now() - object.pausedAt;
        object.pausedAt = null;
        if (object.move) {
            object.move.startedAt += heldMs;
            const length = lengthOf(object.move.path);
            if (length < 1e4)
                this.scheduleArrival(object, length / object.move.speed * 1000 - (Date.now() - object.move.startedAt));
        }
        this.eachSourceOf(id, source => this.runClock(source));
    }

    removeObject(id: string): boolean {
        const object = this.objects.get(id);
        if (!object)
            return false;
        this.endMove(object, {reason: "stopped"});
        for (const [sourceId, source] of [...this.sources])
            if (source.options.object === id)
                this.disposeSource(sourceId);
        return this.objects.delete(id);
    }

    getObjects(): IWorldObject[] {
        return [...this.objects].map(([id, object]) => ({
            id, ...this.positionOf(object), moving: object.move !== null && object.pausedAt === null, paused: object.pausedAt !== null
        }));
    }

    async loadClip(asset: string): Promise<IWorldClip> {
        const failure = this.failureOf(asset);
        if (failure)
            throw failure;
        return this.addClip(asset, this.durationOf(asset));
    }

    unloadClip(clipId: number): boolean {
        for (const [id, source] of this.sources)
            if (source.clipId === clipId)
                throw new Error(`clip ${clipId} is still used by source '${id}'`);
        return this.clips.delete(clipId);
    }

    createSource(id: string, clipId: number, options: IWorldSourceOptions = {}) {
        if (!this.clips.has(clipId))
            throw new Error(`no clip ${clipId}`);
        if (options.object && !this.objects.has(options.object))
            throw new Error(`no object '${options.object}'`);
        if (this.sources.has(id))
            throw new Error(`source '${id}' exists already`);
        this.sources.set(id, {
            clipId, options, volume: options.volume ?? 1, playing: false, held: false,
            positionMs: options.startOffsetMs ?? 0, startedAt: 0, resolve: null
        });
    }

    playSource(id: string): Promise<IWorldSourceResult> {
        const source = this.sourceOf(id);
        if (source.held) {
            source.held = false;
        } else {
            this.endSource(source, false);
            source.positionMs = source.options.startOffsetMs ?? 0;
        }
        source.playing = true;
        const outcome = new Promise<IWorldSourceResult>(resolve => source.resolve = resolve);
        this.runClock(source);
        return outcome;
    }

    pauseSource(id: string) {
        const source = this.sourceOf(id);
        this.haltClock(source);
        source.held = true;
    }

    stopSource(id: string) {
        this.endSource(this.sourceOf(id), false);
    }

    setSourcePosition(id: string, x: number, y: number) {
        Object.assign(this.sourceOf(id).options, {x, y});
    }

    setSourceVolume(id: string, volume: number) {
        this.sourceOf(id).volume = volume;
    }

    getSourceTime(id: string): number {
        const source = this.sourceOf(id);
        return source.positionMs + (source.timer ? Date.now() - source.startedAt : 0);
    }

    disposeSource(id: string): boolean {
        const source = this.sources.get(id);
        if (!source)
            return false;
        this.endSource(source, false);
        return this.sources.delete(id);
    }

    querySource(id: string): IWorldHearing {
        const {options} = this.sourceOf(id);
        const ear = this.positionOf(this.objects.get(this.listener!)!);
        const owner = options.object ? this.positionOf(this.objects.get(options.object)!) : {x: 0, y: 0};
        const at = {x: owner.x + (options.x ?? 0), y: owner.y + (options.y ?? 0)};
        const distance = Math.hypot(at.x - ear.x, at.y - ear.y);

        const {refDistance = 1, maxDistance = Infinity} = options;
        let loudness = refDistance / Math.max(distance, refDistance);
        if (distance >= maxDistance)
            loudness = 0;
        else if (distance > maxDistance * 0.8)
            loudness *= 0.5 + 0.5 * Math.cos(Math.PI * (distance - maxDistance * 0.8) / (maxDistance * 0.2));
        loudness *= this.muffling(ear, at);

        const bearing = (Math.atan2(at.x - ear.x, at.y - ear.y) * 180 / Math.PI + 360) % 360;
        return {distance, bearing, loudness};
    }

    setSceneDucking(gain: number) {
        this.ducking = gain;
    }

    setRenderer(renderer: "full" | "simple") {
        this.renderer = renderer;
    }

    watch(handler: (event: WorldEvent) => void): DeregisterFunction {
        this.handlers.push(handler);
        return () => {
            this.handlers.splice(this.handlers.indexOf(handler), 1);
        };
    }

    // endregion

    private sourceOf(id: string): FakeSource {
        const source = this.sources.get(id);
        if (!source)
            throw new Error(`no source '${id}'`);
        return source;
    }

    private eachSourceOf(object: string, fn: (source: FakeSource) => void) {
        for (const source of this.sources.values())
            if (source.options.object === object)
                fn(source);
    }

    // The engine sends these a turn later.
    private tellOfAreas(object: string, wasInside: (area: IWorldPoint[]) => boolean, at: IWorldPoint) {
        this.areas.forEach(({corners}, area) => {
            const isNow = isInside(at, corners);
            if (isNow !== wasInside(corners))
                Promise.resolve().then(() => this.emit({type: isNow ? "enter" : "leave", object, area}));
        });
    }

    // Where walls share a corner on the way, only the one that muffles most counts.
    private muffling(from: IWorldPoint, to: IWorldPoint): number {
        const transmissions = new Map<string, number>();
        for (const {line, material, enabled} of this.walls.values()) {
            const crossing = enabled ? crossingOf(lineBetween(from, to), line) : null;
            if (crossing === null)
                continue;
            const place = crossing.toFixed(6);
            transmissions.set(place, Math.min(transmissions.get(place) ?? 1, TRANSMISSION[material]));
        }
        return [...transmissions.values()].reduce((all, each) => all * each, 1);
    }

    private positionOf(object: FakeObject): { x: number, y: number, facing: number } {
        const {x, y, facing, move} = object;
        if (!move)
            return {x, y, facing};

        const {leg, along} = this.whereOn(object, move);
        const [from, to] = [move.path[leg - 1], move.path[leg]];
        const ahead = (Math.atan2(to.x - from.x, to.y - from.y) * 180 / Math.PI + 360) % 360;
        return {
            x: from.x + (to.x - from.x) * along,
            y: from.y + (to.y - from.y) * along,
            facing: move.keepFacing ? facing : move.turned?.leg === leg ? move.turned.facing : ahead
        };
    }

    // The leg ends at the point with this index.
    private whereOn({pausedAt}: FakeObject, {path, speed, startedAt}: Move): { leg: number, along: number } {
        let left = ((pausedAt ?? Date.now()) - startedAt) / 1000 * speed;
        for (let leg = 1; ; ++leg) {
            const length = Math.hypot(path[leg].x - path[leg - 1].x, path[leg].y - path[leg - 1].y);
            if (left < length || leg === path.length - 1)
                return {leg, along: length === 0 ? 1 : Math.min(left / length, 1)};
            left -= length;
        }
    }

    private startMove(object: FakeObject, move: Pick<Move, "path" | "speed" | "keepFacing">, durationMs: number | null): Promise<IWorldMoveResult> {
        return new Promise(resolve => {
            object.move = {...move, startedAt: object.pausedAt ?? Date.now(), resolve};
            if (durationMs !== null && object.pausedAt === null)
                this.scheduleArrival(object, durationMs);
        });
    }

    private scheduleArrival(object: FakeObject, ms: number) {
        object.move!.timer = setTimeout(() => this.endMove(object, {reason: "arrived"}), ms);
    }

    private endMove(object: FakeObject, result: IWorldMoveResult) {
        const move = object.move;
        if (!move)
            return;
        const at = result.reason === "arrived"
            ? {...this.positionOf(object), ...move.path[move.path.length - 1]}
            : this.positionOf(object);
        if (move.timer)
            clearTimeout(move.timer);
        object.move = null;
        Object.assign(object, at);
        move.resolve(result);
    }

    private isHeld(source: FakeSource): boolean {
        const owner = source.options.object ? this.objects.get(source.options.object) : undefined;
        return source.held || (owner !== undefined && owner.pausedAt !== null);
    }

    private runClock(source: FakeSource) {
        if (!source.playing || source.timer || this.isHeld(source))
            return;
        source.startedAt = Date.now();
        if (source.options.loop)
            return;
        const left = this.clips.get(source.clipId)!.durationMs - source.positionMs;
        source.timer = setTimeout(() => this.endSource(source, true), left);
    }

    private haltClock(source: FakeSource) {
        if (!source.timer)
            return;
        clearTimeout(source.timer);
        source.timer = undefined;
        source.positionMs += Date.now() - source.startedAt;
    }

    private endSource(source: FakeSource, finished: boolean) {
        this.haltClock(source);
        source.playing = false;
        source.held = false;
        const {resolve} = source;
        source.resolve = null;
        if (resolve)
            resolve({finished});
    }
}

const ENGINE_CALLS = new Set([
    "getSceneTime", "addWall", "setWallEnabled", "removeWall", "setRoomZone", "setArea", "clearScene", "attachListener",
    "createObject", "setObject", "moveObject", "walkObject", "stopObject", "pauseObject", "resumeObject", "removeObject",
    "getObjects", "loadClip", "unloadClip", "createSource", "playSource", "pauseSource", "stopSource", "setSourcePosition",
    "setSourceVolume", "getSourceTime", "disposeSource", "querySource", "setSceneDucking", "setRenderer", "watch"
]);

function lengthOf(path: IWorldPoint[]): number {
    let length = 0;
    for (let i = 1; i < path.length; ++i)
        length += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
    return length;
}
