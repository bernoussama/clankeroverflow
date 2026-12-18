export async function verifyAdapterWebhook(stripe, request, secret) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");
  return stripe.webhooks.constructEventAsync(body, signature, secret);
}
