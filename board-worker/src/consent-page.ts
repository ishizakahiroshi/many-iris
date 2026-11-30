// The consent page of /authorize: the board owner picks the one role this
// connection gets, then approves or declines with two buttons. Plain functions
// without runtime imports, so test/consent-page.test.mjs can load this file
// directly with Node.
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

/**
 * What one connection may do. "duet": the whole board, and work handed to
 * Claude Duet (Claude and Claude Duet share one connection). "dots": only the
 * work handed to dots. "board": the whole board under the app's own name.
 */
export const ROLES = ["duet", "dots", "board"] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

const CLAUDE_DOMAINS = ["claude.ai", "claude.com", "anthropic.com"];
const CHATGPT_DOMAINS = ["chatgpt.com", "openai.com"];
const within = (domain: string, list: string[]) => list.some((d) => domain === d || domain.endsWith(`.${d}`));

/**
 * The role already selected when the page opens. Only a verified domain (the
 * app's metadata document is served from it) selects one: Claude's apps get
 * the Claude Duet role, ChatGPT gets dots (its dots connection). Any other app
 * starts with nothing selected, and the page cannot be approved until the
 * owner picks a role.
 */
export function suggestedRole(clientDomain: string | undefined): Role | null {
  const domain = clientDomain?.toLowerCase();
  if (!domain) return null;
  if (within(domain, CLAUDE_DOMAINS)) return "duet";
  if (within(domain, CHATGPT_DOMAINS)) return "dots";
  return null;
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One line per role: what the connection may do, and the name its writes carry. */
function roleLine(role: Role, actor: string): string {
  switch (role) {
    case "duet":
      return "Claude・Duet の担当：看板全体を読み書きでき、Claude Duet 宛ての仕事も受け取れます。記録は「duet」（Claude と Claude Duet は接続が共通）";
    case "dots":
      return "dots の担当：dots 宛ての仕事を受け取り、その結果を返せます。記録は「dots」";
    case "board":
      return `通常の接続：看板全体を読み書きできます。記録は「${escapeHtml(actor)}」`;
  }
}

function choice(role: Role, actor: string, selected: Role | null): string {
  const checked = role === selected ? " checked" : "";
  return `<p><label><input type="radio" name="role" value="${role}" required${checked}> ${roleLine(role, actor)}</label></p>`;
}

/**
 * The page itself. A suggested role is shown first and the others fold under
 * "別の役で許可する"; without a suggestion every role is shown and none is
 * selected. Declining needs no role (formnovalidate).
 */
export function consentPage(
  details: Pick<ConsentDescription, "clientName" | "clientDomain" | "redirectHost" | "redirectIsLoopback">,
  handle: string,
  actor: string,
): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `<p>発行元: <strong>${escapeHtml(details.clientDomain)}</strong></p>`
    : `<p>この app は自分で名乗っているだけで、名前は確かめられていません。</p>`;
  const loopback = details.redirectIsLoopback
    ? `<p><strong>この PC の上の app へ鍵を渡します。</strong>自分でいま接続を始めたときだけ許可してください。</p>`
    : "";
  const selected = suggestedRole(details.clientDomain);
  const choices = selected
    ? `${choice(selected, actor, selected)}
<details><summary>別の役で許可する</summary>
${ROLES.filter((role) => role !== selected).map((role) => choice(role, actor, selected)).join("\n")}
</details>`
    : ROLES.map((role) => choice(role, actor, selected)).join("\n");
  return `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Many Iris 看板への接続の許可</title>
<h1>${name} に許可する接続を選んでください</h1>
${origin}
<p>鍵の送り先: <strong>${escapeHtml(details.redirectHost)}</strong></p>
${loopback}
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<fieldset>
<legend>この接続の役</legend>
${choices}
</fieldset>
<p><button name="decision" value="approve">許可する</button> <button name="decision" value="deny" formnovalidate>許可しない</button></p>
</form>
</html>`;
}
