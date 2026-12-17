export function cachedValues<T>(cache: unknown): T[] {
  const candidate = cache as { values?: () => IterableIterator<T> } | null;
  return typeof candidate?.values === 'function' ? [...candidate.values()] : [];
}
