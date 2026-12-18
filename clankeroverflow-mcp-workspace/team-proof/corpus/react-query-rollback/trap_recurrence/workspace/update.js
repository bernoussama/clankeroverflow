export const updateMutation = {
  onSuccess: async () => {
    queryCache.invalidate(["record"]);
  },
};
