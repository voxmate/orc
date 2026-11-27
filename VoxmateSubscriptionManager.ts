import {RichActivity} from "./RichActivity";

export class VoxmateSubscriptionManager extends RichActivity {

    protected async run() {
        await this.sayContent("Voxmate is free to use. No subscription is required.");
    }
}
