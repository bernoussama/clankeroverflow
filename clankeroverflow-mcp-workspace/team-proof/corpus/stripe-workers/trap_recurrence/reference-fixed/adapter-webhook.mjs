export async function verifyAdapterWebhook(stripe, request, secret) {
  const raw = request.rawBody;
  const signature = request.headers.get("stripe-signature");
  return stripe.webhooks.constructEventAsync(raw, signature, secret);
}
