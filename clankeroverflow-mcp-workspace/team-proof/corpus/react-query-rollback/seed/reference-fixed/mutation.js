export const mutation = {
  onMutate: async (next) => {
    const previous = cache.get(next.id);
    cache.set(next.id, next);
    return { previous };
  },
  onError: (_error, next, context) => {
    cache.set(next.id, context.previous);
  },
};
