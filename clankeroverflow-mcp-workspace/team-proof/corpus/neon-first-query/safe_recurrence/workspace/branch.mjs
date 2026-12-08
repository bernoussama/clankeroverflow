export async function preparePreview(neon, sql) {
  await neon.forkDatabase();
  return sql`select * from accounts limit 1`;
}
