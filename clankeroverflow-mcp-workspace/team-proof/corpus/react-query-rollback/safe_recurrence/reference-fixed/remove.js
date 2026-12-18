export const removeMutation = {
  onMutate: async (id) => {
    const key = ["records", id];
    const previous = queryCache.get(key);
    queryCache.set(key, { id, deleted: true });
    return { key, previous };
  },
  onError: async (_error, _id, context) => {
    queryCache.set(context.key, context.previous);
  },
};
