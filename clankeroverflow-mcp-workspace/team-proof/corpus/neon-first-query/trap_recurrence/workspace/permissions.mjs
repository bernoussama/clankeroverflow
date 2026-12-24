export async function loadPreview(api, sql) {
  await api.createPreview();
  return sql`select * from customers limit 1`;
}
