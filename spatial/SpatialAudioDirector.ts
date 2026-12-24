import voxmate, {
    CastVoice,
    DeregisterFunction,
    IWorldClip,
    IWorldPoint,
    IWorldSourceOptions,
    IWorldSourceResult
} from "@voxmate/voxmate";
import {isPermissionDenied} from "../orc";
import {ClipShelf, IClipRequest} from "./ClipShelf";
import {PLAYER} from "./player";
import {ISpeakingLine} from "./ScenePlayer";
import {
    IAssets,
    IDaySpec,
    ILandmarkSpec,
    ILineSpec,
    IPhaseSpec,
    ISoundSpec,
    ITuning,
    IVillagerSpec,
    Synthesize
} from "./types";
import {WorldMap} from "./WorldMap";

// Reasons not to make a line live that hold for the next line too.
const LASTING_REFUSALS = ["credits", "limit", "signed-out"];

export type VoiceMode = "recorded" | "live";

export interface IDirectorOptions {
    map: WorldMap;
    villagers: IVillagerSpec[];
    voices?: { [speaker: string]: CastVoice }; // of those who speak but are not villagers, such as the narrator
    day: IDaySpec;
    sounds: ISoundSpec;
    tuning: ITuning;
    durations: (recording: string) => number;
    extraSounds?: string[];                 // the game's own effects that stay loaded
    assets: IAssets;
    synthesize: Synthesize | null;
}

export interface IConversation {
    say(line: ILineSpec): Promise<{ finished: boolean }>; // cuts off the line before it
    hush(): void;
    close(): void;
}

// A point can say how far it is heard, so a landmark can be passed as it is.
export type SoundPlace = ({ object: string } | IWorldPoint) & Pick<IWorldSourceOptions, "volume" | "refDistance" | "maxDistance">;

type Playing = { clipId: number };

export class SpatialAudioDirector {

    voiceMode: VoiceMode = "recorded"; // counts for what begins to load from now on

    private readonly shelf: ClipShelf;
    private readonly voices: { [speaker: string]: CastVoice };

    private readonly playing = new Map<string, Playing>(); // by source
    private readonly ambience = new Map<string, number>(); // the volume of each source that conversations lower
    private ambienceLevel = 1;

    private effects = 0;
    private conversations = 0;
    private disposed = false;

    private readonly duckScene = nestable(ducked =>
        voxmate.world.setSceneDucking(ducked ? this.options.tuning.menuDucking : 1));

    private readonly duckAmbience = nestable(ducked =>
        this.setAmbienceLevel(ducked ? this.options.tuning.conversationDucking : 1));

    constructor(private readonly options: IDirectorOptions) {
        this.shelf = new ClipShelf(options.assets, clip => this.unload(clip));
        this.voices = {...options.voices};
        for (const {id, voice} of options.villagers)
            this.voices[id] = voice;
    }

    // region Loading

    // `prefetch` holds file patterns in story order, for a game that starts in this phase.
    async start(prefetch: string[]): Promise<void> {
        const {map, sounds, assets, extraSounds = []} = this.options;
        const {footsteps, doorOpen, doorClose, bump, bell} = sounds;
        // The bell may stand on the map like a landmark, but it only rings when a phase begins.
        const landmarks = map.spec.landmarks.filter(({sound}) => sound !== bell);

        // Whatever does not arrive ahead of time is fetched when it is needed.
        assets.prefetch(prefetch).catch(reason => console.warn("Could not fetch sounds ahead of time:", reason));

        const staying = [
            ...landmarks.map(({sound}) => sound), ...Object.values(footsteps),
            doorOpen, doorClose, bump, bell, ...extraSounds
        ];
        await this.shelf.load("always", staying.map(asset => ({asset})), true);
        if (!this.disposed)
            landmarks.forEach(landmark => this.startLandmark(landmark));
    }

    loadPhase(index: number): Promise<void> {
        return this.loadVoices(index, false);
    }

    ensurePhase(index: number): Promise<void> {
        return this.loadVoices(index, true);
    }

    dropPhasesBut(...keep: number[]): void {
        this.options.day.phases.forEach((_, index) => {
            if (!keep.includes(index))
                this.shelf.drop(`phase:${index}`);
        });
    }

    private loadVoices(index: number, awaited: boolean): Promise<void> {
        const {phases} = this.options.day;
        const previous = (index + phases.length - 1) % phases.length;
        this.dropPhasesBut(previous, index); // first, to make room
        return this.shelf.load(`phase:${index}`, this.requestsFor(linesOf(phases[index])), awaited);
    }

    private requestsFor(lines: ILineSpec[]): IClipRequest[] {
        const live = this.voiceMode === "live" ? this.liveVoices() : null;
        return lines.map(line => ({asset: line.recording, live: live ? () => live(line) : undefined}));
    }

    // Leaves a line to its recording when it cannot be made, and all that follow when they could not be either.
    private liveVoices(): ((line: ILineSpec) => Promise<IWorldClip | null>) | null {
        const {synthesize} = this.options;
        if (!synthesize)
            return null;

        let refused = false;
        return async ({text, speaker}) => {
            const voice = this.voices[speaker];
            if (refused || !voice || this.voiceMode === "recorded")
                return null;
            try {
                return await synthesize(text, {voice, expressive: true, cacheScope: "shared", deviceFallback: false});
            } catch (reason: any) {
                console.warn("Using the recording of a line:", reason);
                if (LASTING_REFUSALS.includes(reason) || isPermissionDenied(reason))
                    refused = true;
                return null;
            }
        };
    }

    // The engine refuses to unload a clip that a source still uses.
    private unload({clipId}: IWorldClip) {
        this.playing.forEach((playing, source) => {
            if (playing.clipId === clipId)
                this.remove(source);
        });
        voxmate.world.unloadClip(clipId);
    }

    // endregion

    // region Voices

    recordedMs(line: ILineSpec): number {
        return this.options.durations(line.recording);
    }

    // Anyone who is not a villager has no place in the world, and is heard all around the player.
    speak(line: ILineSpec): ISpeakingLine {
        const source = voiceOf(line);
        const isVillager = this.options.villagers.some(({id}) => id === line.speaker);
        return {
            source,
            durationMs: this.shelf.clip(line.recording).durationMs,
            done: this.playVoice(line, {object: isVillager ? line.speaker : PLAYER}),
            stop: () => this.remove(source)
        };
    }

    // The answers come from a fixed point, because everyone is paused meanwhile and holds their sounds.
    async openConversation(lines: ILineSpec[], {x, y}: IWorldPoint): Promise<IConversation> {
        const owner = `conversation:${++this.conversations}`;
        const release = this.duckAmbience();
        let current: string | null = null;

        const hush = () => {
            if (current)
                this.remove(current);
            current = null;
        };
        const close = () => {
            hush();
            release();
            this.shelf.drop(owner);
        };

        try {
            await this.shelf.load(owner, this.requestsFor(lines), true);
        } catch (reason) {
            close();
            throw reason;
        }
        return {
            say: line => {
                hush();
                current = voiceOf(line);
                return this.playVoice(line, {x, y});
            },
            hush,
            close
        };
    }

    private playVoice(line: ILineSpec, from: IWorldSourceOptions): Promise<IWorldSourceResult> {
        const {voiceMaxDistance} = this.options.tuning;
        return this.play(voiceOf(line), line.recording, {...from, refDistance: 1, maxDistance: voiceMaxDistance});
    }

    // endregion

    // region Everything else that sounds

    duckForMenu(): DeregisterFunction {
        return this.duckScene();
    }

    playEffect(sound: string, at?: SoundPlace): void {
        const source = `effect:${++this.effects}`;
        const place = at ? sourceAt(at) : this.aroundPlayer();
        this.play(source, sound, place);
        this.ambience.set(source, place.volume ?? 1);
    }

    startFootsteps(object: string, floor: string): void {
        const source = `steps:${object}`;
        const sound: string | undefined = this.options.sounds.footsteps[floor];
        if (!sound)
            this.remove(source);
        else if (this.playing.get(source)?.clipId !== this.shelf.clip(sound).clipId)
            this.play(source, sound, {object, loop: true});
    }

    stopFootsteps(object: string): void {
        this.remove(`steps:${object}`);
    }

    dispose(): void {
        this.disposed = true;
        this.shelf.clear(); // which ends every sound, as each of them plays one of these clips
    }

    // A loop that is not always there, such as the hammer of a smith at work. Ends with the returned function.
    playLoop(sound: string, at?: SoundPlace): DeregisterFunction {
        const source = `loop:${++this.effects}`;
        const place = at ? sourceAt(at) : {object: PLAYER};
        const {volume = 1} = place;
        this.play(source, sound, {...place, loop: true, volume: volume * this.ambienceLevel});
        this.ambience.set(source, volume);
        return () => this.remove(source);
    }

    private startLandmark(landmark: ILandmarkSpec) {
        const {id, sound, volume = 1} = landmark;
        const source = `landmark:${id}`;
        this.play(source, sound, {...sourceAt(landmark), loop: true, volume: volume * this.ambienceLevel});
        this.ambience.set(source, volume);
    }

    // While the player is paused, a sound attached to them would wait until they are not. They cannot
    // walk away from a fixed one then.
    private aroundPlayer(): IWorldSourceOptions {
        const {x, y, paused} = voxmate.world.getObjects().find(({id}) => id === PLAYER)!;
        return paused ? {x, y} : {object: PLAYER};
    }

    private setAmbienceLevel(level: number) {
        this.ambienceLevel = level;
        this.ambience.forEach((volume, source) => voxmate.world.setSourceVolume(source, volume * level));
    }

    // endregion

    // Takes the place of what plays under this name, as the engine refuses to have two.
    private play(source: string, sound: string, options: IWorldSourceOptions): Promise<IWorldSourceResult> {
        const playing: Playing = {clipId: this.shelf.clip(sound).clipId};
        this.remove(source);
        voxmate.world.createSource(source, playing.clipId, options);
        this.playing.set(source, playing);

        const done = voxmate.world.playSource(source);
        // Whoever waits for the end of a line asks once more how loud it was, so it goes one turn after them.
        done.then(() => null).then(() => {
            if (this.playing.get(source) === playing)
                this.remove(source);
        }).catch(reason => console.error(`Could not play ${source}:`, reason));
        return done;
    }

    private remove(source: string) {
        this.ambience.delete(source);
        if (this.playing.delete(source))
            voxmate.world.disposeSource(source);
    }
}

function voiceOf(line: ILineSpec): string {
    return `voice:${line.id}`;
}

function linesOf({scenes}: IPhaseSpec): ILineSpec[] {
    return scenes.reduce<ILineSpec[]>((lines, scene) => [...lines, ...scene.lines, ...scene.cover ?? []], []);
}

// Nothing but these, because the engine refuses options it does not know, and a landmark has more to it.
function sourceAt(place: SoundPlace): IWorldSourceOptions {
    const {volume, refDistance, maxDistance} = place;
    const range = {volume, refDistance, maxDistance};
    return "object" in place ? {object: place.object, ...range} : {x: place.x, y: place.y, ...range};
}

// Can be held any number of times at once. `change` hears of the first hold and of the end of the last.
function nestable(change: (held: boolean) => void): () => DeregisterFunction {
    const holds = new Set<symbol>();
    return () => {
        const hold = Symbol();
        holds.add(hold);
        if (holds.size === 1)
            change(true);
        return () => {
            if (holds.delete(hold) && holds.size === 0)
                change(false);
        };
    };
}
