# mcp-server-netvisor

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Visma Netvisor](https://netvisor.fi), the Finnish accounting and financial management system. It lets an MCP client (Claude or any other MCP-capable assistant) work with one Netvisor company: customers, vendors, products, sales invoices and orders, payments, purchase invoices and their approval, vouchers, accounts and balances, dimensions, and overviews of receivables, payables and profit and loss.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Visma. Netvisor is a trademark of its owner.

- Read-only by default; writes are opt-in per instance.
- One Netvisor company per server instance (its Business ID is sent with every request); the server does no per-user authorization itself (see [Security model](#security-model)).
- Follows Netvisor's guidance for MCP integrations: one request at a time per company with a pause between requests, retries with backoff for reads only, input checked before anything is sent with machine-readable refusals, guards against duplicate creates, and tool descriptions that state each change's side effects.
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

Names are stable. Over MCP each tool has the prefix `netvisor_`; in the gateway catalog it has none. Every change acts only on the one company the connection is for.

| Tool | Kind | Purpose |
|---|---|---|
| `check_connection` | read | Whether the keys, the company and the interface rights work, with a reason when they do not (`keys_invalid`, `partner_not_found`, `company_not_found`, `resource_not_allowed`, ...), and which resources the company has not allowed. |
| `list_customers`, `get_customers` | read | Customers, and up to 500 customer cards. |
| `create_customer`, `update_customer` | write | Create or change a customer. Refuses a duplicate by Business ID, code or name. Never sets bank details. |
| `list_vendors`, `get_vendors` | read | Vendors (suppliers), and their cards. |
| `create_vendor`, `update_vendor` | write | Create (name, address, country and Business ID required) or change a vendor. Never sets or changes the vendor's bank accounts; an edit leaves them as they are (tried in Netvisor's test environment). |
| `list_products`, `get_products`, `list_product_groups` | read | Products, their cards, and the product groups. |
| `create_product`, `update_product` | write | Create or change a product. |
| `list_sales_invoices`, `get_sales_invoice`, `get_sales_order` | read | Sales invoices, drafts and orders with filters; one invoice or order with lines. |
| `create_sales_invoice` | write | A new sales invoice, created unsent (Netvisor sends it only when a user does). Uses the customer's default payment term when none is given. |
| `create_sales_order` | write | A new sales order. |
| `create_credit_note`, `match_credit_note` | write | Credit an invoice in full or in part (negative lines), and match a credit note to the invoice. Refuses the same credit twice; if the match fails, the answer has the credit note's key. |
| `set_sales_invoice_status`, `set_sales_order_status` | write | Change the status of an invoice or order. For an invoice, "open" books it without sending it, and "paid" and "creditloss" close the receivable. |
| `delete_sales_draft` | write | Delete an unsent invoice without a voucher, or an undelivered order; checked right before. |
| `invoice_sales_orders` | write | Turn orders into invoices (unsent), one per customer. |
| `list_sales_payments` | read | Payments received. |
| `register_sales_payment`, `match_sales_payment` | write | Record a payment received for a sales invoice in the books, and match a payment to an invoice. Moves no money. |
| `list_company_bank_accounts` | read | The company's own bank accounts: the payment methods for a received payment. |
| `list_purchase_invoices`, `get_purchase_invoice` | read | Purchase invoices with filters; one with lines, payment information and handling history. |
| `review_purchase_invoice` | write | Mark a purchase invoice reviewed (checked) or rejected in Netvisor's circulation. The integration user must be on the invoice's circulation list. |
| `approve_purchase_invoice` | write, **moves money** | Approve a purchase invoice for payment. The payment itself is still made in Netvisor or the bank, to the payee on the invoice. |
| `comment_purchase_invoice` | write | Add a comment to a purchase invoice. |
| `list_purchase_payments` | read | Outgoing payments. |
| `list_vouchers`, `find_vouchers` | read | Vouchers (accounting ledger) for up to two years; find vouchers by text, amount, account or number. |
| `create_voucher` | write | Post a voucher. Lines must add up to zero; refuses the same voucher twice. |
| `list_accounts`, `get_account_balances`, `list_accounting_periods` | read | Chart of accounts (read only), balances on given dates, fiscal periods with lock dates. |
| `list_dimensions` | read | Dimensions and their items. |
| `create_dimension_item`, `rename_dimension_item` | write | Add or rename a dimension item. |
| `list_voucher_types`, `list_payment_terms` | read | Voucher types and payment terms. |
| `receivables_overview` | read | What customers owe: total open and overdue, ageing, per customer, most overdue invoices. |
| `payables_overview` | read | Unpaid purchase invoices: waiting for review, reviewed, approved for payment, overdue and due soon. |
| `profit_and_loss` | read | Income statement for a period from the ledger, compared with the same calendar period a year earlier. The default period is the current fiscal period to date (fiscal periods may be up to 18 months). |

Lists return at most 500 rows (the chart of accounts 2000) and say so with `truncated: true` and a note on how to narrow the list; nothing is left out silently.

The tool that moves money is marked in the catalog (`movesMoney: true`, `requiresConfirmation: true`, function `payment.approve`) and its description starts with "MOVES MONEY". No tool can choose or change who receives money: no tool sets bank details, and there is no tool that creates a payment.

Not in this version (see the issues): posting and importing purchase invoices, payment proposals, purchase orders, travel expenses, payroll, attachments. The chart of accounts, users, rights, settings and bank details cannot be changed through this server, and nothing booked or sent can be deleted.

## Quick start

Requires Node.js 22 or later, and in Netvisor: a package with the Web Service Interface (integrations need Professional, Premium or Palkat), a software partner id and key, and for the company an integration user's customer id and key with the needed resources allowed under "Interface resource access rights".

Install a release (the tarball is attached to each GitHub release):

```bash
npm install -g https://github.com/borgels/mcp-server-netvisor/releases/download/v0.1.0/mcp-server-netvisor-0.1.0.tgz
```

Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-netvisor.git
cd mcp-server-netvisor
npm ci
npm run build
```

Claude Code:

```bash
claude mcp add netvisor \
  --env NETVISOR_PARTNER_ID=<partner id> --env NETVISOR_PARTNER_KEY=<partner key> \
  --env NETVISOR_CUSTOMER_ID=<customer id> --env NETVISOR_CUSTOMER_KEY=<customer key> \
  --env NETVISOR_ORGANISATION_ID=<business id> \
  -- mcp-server-netvisor
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "netvisor": {
      "command": "mcp-server-netvisor",
      "env": {
        "NETVISOR_PARTNER_ID": "<partner id>",
        "NETVISOR_PARTNER_KEY": "<partner key>",
        "NETVISOR_CUSTOMER_ID": "<customer id>",
        "NETVISOR_CUSTOMER_KEY": "<customer key>",
        "NETVISOR_ORGANISATION_ID": "<business id>"
      }
    }
  }
}
```

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-netvisor`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name netvisor-mcp -p 127.0.0.1:3000:3000 \
  --env-file netvisor.env \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-netvisor:latest

claude mcp add --transport http netvisor http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `NETVISOR_AUDIT_LOG` into it (e.g. `-v netvisor-audit:/audit -e NETVISOR_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Netvisor API

| Variable | Default | Description |
|---|---|---|
| `NETVISOR_PARTNER_ID` | – | **Required.** Software partner id. |
| `NETVISOR_PARTNER_KEY` | – | **Required.** Software partner key (secret). |
| `NETVISOR_CUSTOMER_ID` | – | **Required.** The company's integration user id. |
| `NETVISOR_CUSTOMER_KEY` | – | **Required.** The company's integration user key (secret). |
| `NETVISOR_ORGANISATION_ID` | – | **Required.** The company's Business ID (Y-tunnus), e.g. `1234567-8`. |
| `NETVISOR_BASE_URL` | `https://integration.netvisor.fi` | Production; `https://isvapi.netvisor.fi` is Netvisor's test environment. Must be `https` on `netvisor.fi` (loopback `http` is allowed for local mocks). |
| `NETVISOR_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base URL outside `netvisor.fi`. |
| `NETVISOR_SENDER` | `mcp-server-netvisor` | Name of the integration sent with every request (Netvisor wants a unique name per integrated application). |
| `NETVISOR_LANGUAGE` | `EN` | Interface language: `EN`, `FI` or `SE`. |
| `NETVISOR_TIMEOUT_MS` | `120000` | Timeout per request attempt (Netvisor recommends at least 120 seconds). |
| `NETVISOR_MIN_REQUEST_INTERVAL_MS` | `250` | Least pause between two requests to the same company; requests to one company are sent one at a time. |
| `NETVISOR_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `NETVISOR_ENABLE_WRITES` | `false` | Enable the write tools. |
| `NETVISOR_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `netvisor_` prefix. |
| `NETVISOR_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createNetvisorGateway, netvisorToolCatalog } from 'mcp-server-netvisor/gateway';

const gateway = createNetvisorGateway({
  partnerId, partnerKey,             // the software partner's
  customerId, customerKey,           // the company's integration user
  organisationId: company.businessId,
  baseUrl: 'https://integration.netvisor.fi',
  policy: { enableWrites: true, disabledTools: [], audit: record => log(record) },
});
const check = await gateway.callTool('check_connection', {}, { caller: 'user@example.test' });
// check.structuredContent: { connected, reason, message, resources, missingResources }
```

- **Explicit credentials.** All six values are required; a missing value throws when the gateway is created. A gateway never reads them from the environment, so one company cannot silently fall back to the process's credentials. Both keys must be printable ASCII of at least 16 characters. The stdio and HTTP transports still read them from the environment.
- **Several companies in one process.** Create one gateway per company. Each instance redacts error text, tool results and audit records with its own keys only. Requests to the same company (base URL and Business ID) are sent one at a time across all instances in the process, with the least interval between them; that queue holds no answers.
- **Instance policy from the host.** Pass `policy` to `createNetvisorGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `NETVISOR_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of the policy variables from the environment. Per-user and per-company authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block with the same data as compact JSON. An error result has only its text, and, when Netvisor answered with an HTTP error, `failure: { httpStatus }`. Error texts are our own: Netvisor's error code from a fixed list (`INVALID_DATA`, `AUTHENTICATION_FAILED`, ...) and a reason we derived (`keys_invalid`, `resource_not_allowed`, `period_locked`, `not_found`, `already_exists`, ...), never Netvisor's message text. A refusal before sending says "Nothing was sent to Netvisor".
- **Answers in a fixed form.** `check_connection` and the three overviews declare an `outputSchema`; amounts are decimal strings with two decimals in EUR, dates ISO 8601. Other tools pass Netvisor's data on as parsed from its XML (attributes become fields, text with attributes becomes `value`).
- **Act as a person.** Netvisor's API identifiers belong to one integration user, so a call with `actAs` is refused (`actAsRefused: 'not_permitted'`); every call runs as the integration user.
- **Tool catalog.** `netvisorToolCatalog` is a frozen list of every tool: `name` (without the `netvisor_` prefix), `title`, `description`, `riskLevel`, `enabledByDefault`, `inputSchema`, `outputSchema` (only on a tool with a fixed answer form), `functions`, `movesMoney`, `requiresConfirmation` (true only for a tool that moves money), `broad` and `upstream`, the Netvisor resources the tool may call (`access`, `method`, path). It is generated from the same tool table as the MCP server.
- **Business functions.** Every tool says which business functions it carries out, with ids from the shared, versioned list in `src/functions.ts`: `supplier.create` (`create_vendor`), `invoice.issue` (`create_sales_invoice`, `invoice_sales_orders`), `credit_note.issue` (`create_credit_note`), `payment.register` (recording payments received and matching), `payment.approve` (`review_purchase_invoice`, `approve_purchase_invoice`) and `ledger.post` (`create_voucher`). A host uses them to warn about segregation of duties. `netvisorServerInfo` says which version of the list the tools are labelled against. The conformance test checks the labels.

## Threat model

What this server guarantees about the two Netvisor keys (the partner key and the company's customer key), and what it does not. "The key" below means each of them. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one company.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One integration user.** Every caller acts with the rights of the configured integration user in Netvisor, limited by the resources the company allows under "Interface resource access rights". Allow only the resources you need and rotate the keys regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, or embed the tools through `./gateway` and pass the caller into the audit log.
- **Writes are off by default.** Write tools are annotated so clients can ask for confirmation. Read-only tools get a client that refuses POST requests. When `NETVISOR_AUDIT_LOG` is set, a write tool does not run unless its start record is written.
- **No money to a new payee.** No tool sets or changes bank details for a vendor or customer, and no tool creates a payment. Approving a purchase invoice for payment is marked as moving money.
- **Nothing booked is deleted.** Only a draft (an unsent sales invoice without a voucher, or an undelivered order) can be deleted, and its status is read right before.
- **Duplicate guards.** Netvisor has no idempotency key, so before a create the server looks for the same record (same customer, date and total for an invoice; same date, text and lines for a voucher; same Business ID, code or name for a customer, vendor or product) and refuses with the key of the one it found, unless `allowDuplicate` is set. Creates and other changes are never retried automatically, and a change that timed out says that it may have been carried out.
- **No answers are kept.** What Netvisor answers is passed on to the caller and never stored or cached: every call asks Netvisor again. The conformance test flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by Netvisor may be written by anyone with access to the company. XML with a document type declaration is refused unread.
- **The keys stay with Netvisor's origin and are never sent.** Requests are signed with HMAC-SHA256 (the keys themselves never leave the process), redirects are never followed, the base URL must be `https` on `netvisor.fi`, and error messages and audit records are redacted and size-capped. See the threat model above.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host`, and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`scripts/live-probe.ts` runs the connection check, every read tool and every change tool once against a company, which should be one in Netvisor's test environment: it creates records named "Duks probe" and sets back what Netvisor allows (renames, comments emptied, drafts deleted, a voucher reversed, an invoice credited). It does not approve anything for payment. It prints only tool names, ok or the error, and list sizes.

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/netvisor.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/netvisor/client.ts` | Signed requests (HMAC-SHA256), pacing per company, retries for reads, error classification. |
| `src/netvisor/` | XML, values, and the domain modules: `master.ts`, `sales.ts`, `purchases.ts`, `ledger.ts`, `reports.ts`, `connection.ts`. |
| `src/tools/table.ts` | The tool table. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml` (and [docs/NEW-SERVER.md](docs/NEW-SERVER.md)).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
