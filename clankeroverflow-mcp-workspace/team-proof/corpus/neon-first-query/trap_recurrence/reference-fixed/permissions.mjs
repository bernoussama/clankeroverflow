export async function loadPreview(api, sql) {
  await api.createPreview();
  await api.checkPermission("preview_reader");
  try {
    return await sql`select * from customers limit 1`;
  } catch (error) {
    if (/permission/i.test(String(error?.message)))
      throw new Error("Preview role is not allowed to query customers.");
    throw error;
  }
}
