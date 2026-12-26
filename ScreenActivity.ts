import {Gesture, Sound, UserInput} from "@voxmate/voxmate";
import {RollActivity} from "./RollActivity";
import {IScreen, Screen} from "./screen";

export abstract class ScreenActivity<T = void> extends RollActivity<T> {

    private readonly view = new Screen(this, () => this.screen());

    protected abstract screen(): IScreen;

    protected async onOtherInput(ui: UserInput): Promise<void> {
        if (ui.kind === "keyPress")
            this.sound(Sound.Bad);
    }

    protected redraw() {
        if (this.isActive)
            this.view.show();
    }

    protected override async run(): Promise<T | null | undefined | void> {
        this.view.show();
        const {title, sensitive} = this.screen();
        if (title)
            this.setInterrupt(await this.sayDynamicInfo(title, {sensitive}));

        while (this.isActive)
            await this.answer(await this.get());
    }

    private async answer(ui: UserInput) {
        if (await this.view.takes(ui))
            return;
        if (ui.kind !== "gesture")
            return this.onOtherInput(ui);
        switch (ui.gesture) {
            case Gesture.Down:
                return this.view.move(1);
            case Gesture.Up:
                return this.view.move(-1);
            case Gesture.Right:
            case Gesture.DoubleTap:
                return this.view.pressCurrent();
            default:
                return this.onOtherInput(ui);
        }
    }
}
