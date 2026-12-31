/** "1 patrull", "2 patruller". */
export const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Alva, Bo och Cleo". */
export const listed = (parts: string[]) => new Intl.ListFormat('sv').format(parts);
