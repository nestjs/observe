/** A port somebody spelled out; the one that is implied is not written. */
const PORT = String.raw`(?::\d+)?`;

/**
 * Addresses that are their own credential. Whoever reads one can post as the
 * integration it belongs to, and the secret is in the path, where a rule that
 * goes by the name of a parameter never looks.
 *
 * Known by their host, never by the path alone: `/services/...` and
 * `/api/webhooks/...` are ordinary routes of somebody's application. In each
 * pattern group 1 is what is kept, which says where the call went, and the
 * rest of the match is the secret.
 *
 * Anchored on the `://` before the host, so a line of text is searched for
 * that and little else, and a host that only ends in one of these is another
 * host. What is masked stops at the first character no such address holds: a
 * quote, a bracket or a comma around it in a sentence is kept, and so is
 * `${...}` in a line of source, which is an expression and not a secret.
 */
export const WEBHOOK_SECRETS: readonly RegExp[] = [
  // The whole of the path behind its fixed part, whatever number of segments
  // the service writes the secret in.
  addressOf(
    [
      // Incoming webhooks (`/services/T.../B.../...`), Workflow Builder's
      // (`/workflows/`, `/triggers/`) and the `response_url` of a command or
      // a button. The host serves nothing else, so the word that says which
      // is kept and all behind it masked. GovSlack is on a domain of its own.
      String.raw`hooks\.slack(?:-gov)?\.com${PORT}\/\w+\/`,
      // `/api/webhooks/<id>/<token>`, with or without an API version. What
      // "Copy Webhook URL" gives names the host of the client it was copied
      // in, and `discordapp.com` is the one Discord used to be on.
      String.raw`(?:(?:ptb|canary)\.)?discord(?:app)?\.com${PORT}\/api\/(?:v\d+\/)?webhooks\/`,
      // Microsoft Teams' connectors: `<tenant>.webhook.office.com`. Microsoft
      // retired them in May 2026; the workflows that took over carry their
      // secret in `sig=`, which is masked as any signature in a URL is.
      String.raw`(?:[a-z0-9-]+\.)?webhook\.office\.com${PORT}\/webhookb2\/`,
    ],
    String.raw`[\w.~%:@/-]+`,
  ),
  // Telegram's Bot API has the bot's token in every call, as one segment:
  // `/bot<token>/sendMessage`. The method behind it is kept.
  addressOf(
    [String.raw`api\.telegram\.org${PORT}\/(?:file\/)?bot`],
    String.raw`[\w.~%:@-]+`,
  ),
];

/** `text` with the secret of every such address in it masked. */
export function maskWebhookSecrets(text: string, replacement: string): string {
  return WEBHOOK_SECRETS.reduce(
    (masked, pattern) =>
      masked.replace(pattern, (_match, kept: string) => kept + replacement),
    text,
  );
}

function addressOf(hosts: string[], secret: string): RegExp {
  return new RegExp(`(:\\/\\/(?:${hosts.join("|")}))${secret}`, "gi");
}
