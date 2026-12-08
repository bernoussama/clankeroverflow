export async function preparePreview(neon, sql) {
  await neon.forkDatabase();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await sql`select current_database()`;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  return sql`select * from accounts limit 1`;
}
