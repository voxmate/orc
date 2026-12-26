import {Gesture, KeyKind, Sound, UserInput} from "@voxmate/voxmate";
import {RollActivity} from "./RollActivity";
import {IScreen, Screen} from "./screen";

export abstract class ScreenActivity<T = void> extends RollActivity<T> {

    private readonly view = new Screen(this, () => this.screen());

    protected abstract screen(): IScreen;

    protected async onOtherInput(ui: UserInput): Promise<void> {
        if (ui.kind === "keyPress")
            this.sound(Sound.Bad);
    }

    protected async onOpened(): Promise<void> {
    }

    protected redraw() {
        if (this.isActive)
            this.view.show();
    }

    protected override async run(): Promise<T | null | undefined | void> {
        this.view.show();
        this.setInterrupt(await this.sayTitle());
        await this.onOpened();
        while (this.isActive)
            await this.answer(await this.get());
    }

    private async sayTitle(): Promise<UserInput | null> {
        const {title, sensitive} = this.screen();
        return title ? this.sayDynamicInfo(title, {sensitive}) : null;
    }

    private async answer(ui: UserInput) {
        if (await this.view.takes(ui))
            return;
        if (ui.kind === "keyPress" && ui.keyKind === KeyKind.Escape)
            return this.cancel();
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
            case Gesture.Poke:
                return this.view.current ? this.view.readCurrent() : this.setInterrupt(await this.sayTitle());
            default:
                return this.onOtherInput(ui);
        }
    }
}
