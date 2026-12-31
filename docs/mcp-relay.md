# MCP relay

Reach a project's MCP server from a client such as ChatGPT or Claude when the computer has no public URL. This is the
outbound link and public endpoint of the framework's [MCP relay slot](https://github.com/fyso-dev/agentic-framework/blob/main/docs/extensions-contract.md#mcp-relay-d130) (D130).

## Turn it on

1. Set the Copier answer `mcp_relay_service` to the HTTPS origin of the relay. It needs `biz_access_organization`.
2. Connect Fyso Biz in the Setup tab. The link signs in with that `framework_access` grant.
3. Turn the switch on in `#/mcp`. Until then nothing is reachable.
4. `mise run biz:relay:status` prints the address: `https://<relay-host>/mcp/instances/<id>`.

The doctor reports the link as `idle`, `connected` or `failing`; only `failing` is an error. It is not available on
native Windows.

## What it allows

- Only the Fyso Business account that linked the instance, in an organization the service lists.
- Only the framework's Operate tools, further limited by that person's current grants (`app:mcp`, `mcp:tool:*`,
  `cuidado`, a frozen project).
- The client's token stays at the relay. The link authenticates to the project's MCP socket with its own secret,
  new on each start and for each account; only its digest is kept, in `.data/ext/biz/mcp-relay.json`.
- Connecting another account in Setup gives the instance a new address and secret, and calls still waiting for the
  earlier account are not delivered.
- In a project that opted in, **every** credential this extension issues is a relay credential, including the existing
  remote MCP token of `/profile/mcp-token`: it is limited to Operate and needs the switch on.
- Biz's userinfo does not say which client a token was issued for, so any `framework_access` token of the owner is
  accepted.

## Deploy the service

The relay is the `McpRelay` Durable Object of `service/worker.mjs`, in the same Worker as panel publication. Add to its
configuration (see `service/wrangler.example.toml`): the `MCP_RELAY` binding, the `v2` migration, a route for the relay
host, `MCP_RELAY_HOST`, `BIZ_ORIGIN` and `MCP_RELAY_ORGANIZATIONS` (comma-separated; empty disables it).

Limits: 1 MiB per request, 5 MiB per response, 16 pending calls per instance, 40 seconds per call. When the computer
is off, the client gets a JSON-RPC error that says since when. There is no streaming. The computer runs up to 4 calls at
once, and others wait within the same 40 seconds.

A lost instance ID (deleted `.data/`) yields a new address; the old one stays owned and offline.
