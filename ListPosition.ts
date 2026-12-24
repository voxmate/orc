export function nextPosition(position: number, length: number): number {
    return length > 0 ? Math.min(position + 1, length) : 0;
}
