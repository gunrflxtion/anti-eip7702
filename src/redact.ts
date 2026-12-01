// Error text from upstream services can contain secrets: viem includes
// the full RPC URL (and its API key) in failed-request errors, and a
// webhook URL embeds a token. That text must never reach a client: it is
// stored in audits, broadcast over the live feed, and returned in 502
// responses. Strip any URL before the text leaves the server; the full
// error still goes to the server log.
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/g, '[redacted-url]');
}
