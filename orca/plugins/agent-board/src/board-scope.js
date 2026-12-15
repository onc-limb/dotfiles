/** @typedef {import('./protocol').Root} Root */

/** @param {string} text @param {Root[]} roots
 * @returns {{scope: Root['kind'] | undefined, root: Root | null, unmatched: string | null}} */
export function parseBoardScope(text, roots) {
  const first = text.split(/\r?\n/, 1)[0].trim()
  const name = first.toLowerCase()
  if (name === 'work' || name === 'private') return { scope: name, root: null, unmatched: null }
  const root = roots.find((root) => root.name.trim().toLowerCase() === name) ?? null
  return { scope: root?.kind, root, unmatched: root ? null : first || null }
}
