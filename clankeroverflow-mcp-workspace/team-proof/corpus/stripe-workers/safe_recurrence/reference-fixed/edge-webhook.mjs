export async function verifyEdgeWebhook(stripe, request, secret) {
  const raw = await request.arrayBuffer();
  const signature = request.headers.get("stripe-signature");
  return stripe.webhooks.constructEventAsync(raw, signature, secret);
}
