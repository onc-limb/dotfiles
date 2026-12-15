/** @param {string} path */
export function pathKey(path) {
  return path.replace(/\/+$/, '') || '/'
}
