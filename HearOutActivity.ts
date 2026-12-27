import {Gesture, HapticSignal, ISpeechOptions, Sound, UserInput} from "@voxmate/voxmate";
import {Activity, Sayable} from "./orc";

const CHOICES: Gesture[] = [Gesture.Right, Gesture.DoubleRight, Gesture.DoubleTap];
const WAYS_OUT: Gesture[] = [Gesture.Left, Gesture.DoubleLeft];
const MOST_SILENT_READINGS = 2;

function isOneOf(gestures: Gesture[], ui: UserInput | null): boolean {
    return ui?.kind === "gesture" && gestures.includes(ui.gesture);
}

export class HearOutActivity extends Activity<boolean> {

    constructor(private readonly question: Sayable, private readonly speech: ISpeechOptions) {
        super({isSubordinate: true});
    }

    protected async run(): Promise<boolean> {
        this.tapInput(ui => isOneOf(CHOICES, ui), () => {
            this.sound(Sound.SoftClick);
            this.haptic(HapticSignal.Tick);
        });
        return await this.orchestrator.speakingOnOver(CHOICES, () => this.isHeardOut());
    }

    private async isHeardOut(): Promise<boolean> {
        let silentReadings = 0;
        while (silentReadings < MOST_SILENT_READINGS) {
            const {isHeard, cutOffBy} = await this.readOnce();
            if (isHeard) return true;
            if (isOneOf(WAYS_OUT, cutOffBy)) return false;
            if (!cutOffBy) silentReadings++;
        }
        this.sound(Sound.Bad);
        return false;
    }

    private async readOnce(): Promise<{isHeard: boolean, cutOffBy: UserInput | null}> {
        try {
            const {playedToCompletion, interruptionInput} = await this.sayOnce(this.question, this.speech);
            return {isHeard: playedToCompletion, cutOffBy: interruptionInput};
        } catch (e) {
            if (this.isFlowControl(e)) throw e;
            return {isHeard: false, cutOffBy: null};
        }
    }
}
