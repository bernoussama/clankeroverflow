export async function verifyWebhook(stripe, rawBody, signature, secret) {
  return stripe.webhooks.constructEventAsync(rawBody, signature, secret);
}
