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
