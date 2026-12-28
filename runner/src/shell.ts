/** `s` as one word of a POSIX shell command. */
export const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
