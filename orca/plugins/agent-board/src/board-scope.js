/** @typedef {import('./protocol').BoardScope} BoardScope */

/**
 * A board file may name the one scope it shows: `work` or `private` on its first line.
 * An empty file, or anything else, shows every task and keeps the scope buttons.
 * @param {string} text
 * @returns {'work' | 'private' | undefined}
 */
export function parseBoardScope(text) {
  const first = text.split(/\r?\n/, 1)[0]?.trim().toLowerCase()
  return first === 'work' || first === 'private' ? first : undefined
}
