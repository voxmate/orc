export interface ISquare {
    i: number;
    j: number;
}

export function nameOnCompass({i, j}: ISquare): string {
    const sides = [["North", "", "South"][j], ["West", "", "East"][i]];
    if (sides.some(side => side === undefined))
        throw new Error(`Column ${i}, row ${j} is not in a grid of 3 by 3.`);
    const named = sides.filter(side => side);
    return named.length ? `${named.join(" ")}ern` : "Central";
}
