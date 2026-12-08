export async function createBranchAndQuery(neon, sql) {
  await neon.createBranch();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await sql`select 1`;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  return sql`select * from users limit 1`;
}
