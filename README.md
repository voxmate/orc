# @voxmate/orc

Voxmate ORC — the Orchestrator, Activity bases, and UI helpers voxlets are written against: `RollActivity` (speech + input loop), `RichActivity` (HTTP/tasks), `SmartListActivity`, socket activities, pickers, and friends.

Voxlets import this surface as `voxmate/orc/*`; the Voxmate build pipeline resolves that alias to this package. Depends on `@voxmate/voxmate` (expected as a sibling `../common` checkout when developing in the Voxmate monorepo).

```
npm install @voxmate/orc
```

## Calling your backend

```ts
const forum = useBackend<typeof Forum>({reads: ["getFeed", "getThread"]});
```

When the connection drops during a call named in `reads`, the engine waits for the network and sends it once more. Every other action is sent once: its error satisfies `isUnanswered(e)`, and the server may or may not have carried it out, so say so instead of sending it again.

## Games in a world of sound

`@voxmate/orc/spatial` builds audio games in which the player walks through a place and finds their way by ear. It works on top of `voxmate.world`, which moves everybody, stops them at walls and makes the sound.

- `SpatialWorld` holds a map with walls, doors, rooms and landmarks, the villagers, and a day of phases in which they walk about and talk. It needs no controls and can be tested without any.
- `SpatialWorldActivity` puts it on the phone: gestures, menu, help, and pausing the world while something else is open.
- Drivers decide how the player moves, and can be changed during play: `SwipeTurnUx`, `CompassWalkUx` and `ExploratoryPlaneUx`, a map to touch.

```ts
import {ExploratoryPlaneUx, IInteractable, SpatialWorld, SpatialWorldActivity, SwipeTurnUx} from "@voxmate/orc/spatial";

class Village extends SpatialWorldActivity {
    constructor() {
        super(
            timers => new SpatialWorld({map, villagers, day, sounds, durations, prefetch, player, timers}),
            timers => [new SwipeTurnUx(), new ExploratoryPlaneUx(timers)]);
    }

    protected async onInteract(target: IInteractable) {
        if (target.kind === "villager")
            await this.aside(() => this.talkTo(target.id));
        else
            await super.onInteract(target);
    }

    // openJournal() and openSettings() are the game's too.
}
```

Whatever speaks at length or shows a `Rolodex` belongs in `aside()`. It pauses the world, puts the controls away, and brings everything back afterwards.
