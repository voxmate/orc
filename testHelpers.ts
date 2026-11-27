export async function flushMicrotasks(turns: number = 12): Promise<void> {
    for (let i = 0; i < turns; ++i)
        await Promise.resolve();
}
