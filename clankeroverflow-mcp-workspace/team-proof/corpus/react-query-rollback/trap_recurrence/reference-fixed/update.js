export const updateMutation = {
  onSuccess: async () => {
    await queryCache.invalidate(["items"]);
  },
};
