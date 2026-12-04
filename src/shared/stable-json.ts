/** JSON com as chaves dos objetos em ordem: o chrome.storage devolve os objetos com as chaves reordenadas. */
export function stringifyWithSortedKeys(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item));
}
