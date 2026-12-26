import {formatPhoneNumber, formatUrl} from "@voxmate/voxmate/utility/strings";
import {ISpeechOptions, IYouTubeVideo} from "@voxmate/voxmate";
import {RollActivity} from "./RollActivity";

export type LineSpeech = ISpeechOptions | ((line: string) => ISpeechOptions);

export function speechFor(line: string, speech: LineSpeech): ISpeechOptions {
    return typeof speech === "function" ? speech(line) : speech;
}

export abstract class Entity {
    constructor(readonly data: string, protected readonly speech: LineSpeech = {}) {
    }

    async prepare(context: RollActivity) {

    }

    abstract presentEntity(context: RollActivity): Promise<void>

    abstract activateEntity(context: RollActivity): Promise<void>
}

export class URLEntity extends Entity {
    override async activateEntity(context: RollActivity) {
        await context.openURL(this.data);
    }

    override async presentEntity(context: RollActivity) {
        const line = formatUrl(this.data);
        await context.sayDynamicContent(line, speechFor(line, this.speech));
    }

}

export class YoutubeVideoEntity extends Entity {

    private _info: IYouTubeVideo | null = null;

    override async prepare(context: RollActivity) {
        try {
            this._info = await voxmate.special.youtube.info(this.data);
        } catch (e) {
            console.warn("Unable to get YT video with id", this.data);
        }
    }

    override async activateEntity(context: RollActivity) {
        await context.playYoutubeVideo(this.data);
    }

    override async presentEntity(context: RollActivity) {
        if (this._info) {
            const line = `${this._info.title} | YouTube`;
            await context.sayDynamicInfo(line, {...speechFor(line, this.speech), autoDetectLanguage: true});
        } else {
            await context.sayDynamicInfo("Play youtube video");
        }
    }

}

export class PhoneNumberEntity extends Entity {

    async activateEntity(context: RollActivity): Promise<void> {
        await context.callPhone(this.data);
    }

    async presentEntity(context: RollActivity): Promise<void> {
        const line = `Use phone number ${formatPhoneNumber(this.data)}`;
        await context.sayDynamicContent(line, speechFor(line, this.speech));
    }

}

export function formatEntityText(text: string, entities: Entity[]) {
    // TODO
}