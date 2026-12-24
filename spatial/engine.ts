import voxmate from "@voxmate/voxmate";
import {IAssets, Synthesize} from "./types";

// The typings of @voxmate/voxmate have no voxmate.assets yet, and an older engine has neither of the two.
// This is the one place that has to change when both are everywhere.
const engine = voxmate as unknown as {
    assets?: IAssets;
    audio: { synthesize?: Synthesize };
};

// There is nothing to wait for, because world.loadClip fetches files by itself.
const NO_ASSETS: IAssets = {
    prefetch: () => Promise.resolve(),
    ensure: () => Promise.resolve()
};

export function engineAssets(): IAssets {
    return engine.assets ?? NO_ASSETS;
}

export function engineSynthesize(): Synthesize | null {
    const {audio} = engine;
    return audio.synthesize?.bind(audio) ?? null;
}
