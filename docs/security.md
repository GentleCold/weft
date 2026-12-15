# Network and security

How the parts reach each other, what is encrypted, what the relay and a
proxy see, and what an outsider can do.

### Machine settings and migration

An explicit request in the harness settings tab opens the machine's user
configuration over its encrypted daemon connection. It may include credentials
or commands. Close the editor when finished. Weft never requests authentication
files as configuration. It checks the revision and JSON or TOML format before
replacing the selected settings file. A symlink or non-regular file cannot
be edited here. Per-bot environment overrides may select another directory.

Each daemon keeps named model providers and bot environment overrides in
an authenticated, encrypted file. The app sends changes over the machine
tunnel. The Hub receives opaque references. A separate owner-only key in
the data directory protects a copy of the encrypted file, not an attacker
who can read the entire installation. Protect the directory like a password.
Changing the destination requires entering its key again. An exit must
recognize the destination before forwarding a request. Its operator can
see the request. Existing self-hosted bots retain their original settings
until migrated. Editing a bot does not erase old exports or backups.

Language servers run only when an absolute executable path is configured on
the daemon. They can run project build scripts and read files as that user.
Enable them only for trusted checkouts. Read-only browsing in the app does
not sandbox external tools.

Cloud migration must keep the existing relay paths available. The control
plane and relay have different roles. The Cloudflare deployment uses a
Durable Object for encrypted metadata, independent device authorization and
email verification. Session content, CLI settings, and provider keys belong
on the machines. Clients connect to the machines directly through encrypted
tunnels. A legacy token must never become a cloud device credential.

### Dedicated machines

For mutually untrusted bots, provision a separate VM, container or OS user
with its own home, daemon directory and checkout for each bot. Do not mount
another bot's home, credentials, SSH agent, container socket or workspace.
Restrict networking at the host. Select **Dedicated machine** before copying
the join command, or add `--dedicated` to `weftd --invite`. Use a fresh data
directory. The Worker and daemon reject multi-bot configurations and disable
project transfers and provider routing for this enrollment. A recycled bot
still counts. Rebuild the environment before giving it to another owner.

Process and file isolation come from the OS. The transfer switch on an
ordinary machine does not provision a sandbox. A paired client can still
manage all machines and make encrypted backups. Protect client access.

### Cloud hub deployment

A personal Worker can serve the relay and a separate Hub Durable Object
at `/weft/v1`. Control messages use TLS. The Worker is trusted to manage
access and address machines. It sees the index while processing a request.
Persistent records use AES-256-GCM with a deployment secret and fresh
nonces. Protect the Worker account, secret bindings and deployment access.
No session items, bot environment values or model API keys belong in this
index. Machine and client roles have independent credentials. Invitations
expire, are single use and require an email challenge through SMTP over TLS.
Specify the recipient at deployment time. A paired client can revoke a
device. A machine can report status only for its sessions.

A machine listens in its own relay room. Clients and machines exchange
X25519 public keys via the authenticated control connection. A separate
shared secret for each pair authenticates Noise tunnels. A daemon removes
cloud access on loss of the control connection. Roles that only forward
model traffic cannot use the session API. Machine isolation excludes it
from forwarding and project transfers. Agents on the same operating system
account share its privileges. Use separate accounts or machines for
untrusted code.

### Existing self-hosted connections

The hub and the daemons listen on this machine only (`127.0.0.1`, ports
7717 and 7718). Every connection is a tunnel through the relay, encrypted
from end to end (Noise `NNpsk0` with X25519, ChaCha20-Poly1305 and
SHA-256). The key comes from the token or, while a device pairs, from the
secret in its pairing code, and the handshake names the node it is meant
for. A tunnel opened without the key, or led to another node, is refused.

The relay holds no key and stores nothing. It sees the IP addresses that
connect, the name of the room (derived from the token), the names of the
nodes in it, and when and how much they send. Whoever runs it can cut
connections; they can read and forge nothing.

The hub and the daemon go to the relay straight, or through an HTTP proxy
when their environment names one: `HTTPS_PROXY=http://host:port`.
`ALL_PROXY` counts as well, and `NO_PROXY` lists the hosts to reach
straight. The proxy is asked for a tunnel to the relay, so it sees the
relay's address and what the relay would see, and no more. A SOCKS proxy
is not supported. The CLIs that the daemon starts inherit these variables:
name in `NO_PROXY` what they should reach straight.

Only a holder of the token can listen in a room: the relay asks for a key
derived from the token and checks it against the room's name. A pairing
code carries the room's name, not that key, so someone who has seen a code
cannot take the hub's or a machine's place.

What an outsider can do is use the relay up. Anyone who knows its address
can send it requests, and each one counts against the Cloudflare plan's
daily allowance, whatever the relay answers; when the free plan's is spent,
the relay refuses connections until the next day (UTC). Asking for the
token inside the relay would not help: a request is counted as soon as it
reaches the relay.

What helps is a rule in front of the relay. With the relay on a domain of
your own, `weft-hub fence` prints a Cloudflare rule that turns away every
request that does not name your hub's room, before it reaches the relay and
before it counts ([setup, step 8](setup.md#8-fence-the-relay-optional)).
The room's name is derived from the token and travels in pairing codes, so
behind the fence the only strangers left are those who have seen a code.
They get as far as the handshake. There a node keeps at most 32 callers
that have not shown the key and drops the oldest for a newer one, so a
flood does not lock you out of a relay that still answers. A relay on a
`workers.dev` address cannot be fenced: the rule belongs to a domain.

Each hub has its own token shared by its devices and machines. If a device
is lost, stop each affected local hub and run `weft-hub token --new`
before restarting. The old token can no
longer connect. Then join every daemon again
(`weftd --token <new token>`) and pair every device again.

On a machine other people log into, the local ports are open to them, and
so is anything else on `127.0.0.1`. The token still guards both.

A pairing code hands the token to the device that redeems it. Until it is
used or runs out, keep the code and its QR code to yourself. The phone app
asks for the camera to read that QR code and for nothing else: it looks
through the camera's pictures on the device and keeps none.

The legacy token remains in the local hub database and `daemon.json`.
The app encrypts saved credentials with a non-exportable device key.
Code running in its WebView can still use that key. The app keeps, unencrypted
in its own storage on the device, the hub's lists, the items of the
sessions opened there and the messages waiting to go out, until the device
is unpaired. The hub's database also holds
the provider key and the push address. The hub and the daemon close their
data directory to every user but its owner each time they start.

A notice carries the session's title, which is the start of its first
message, and the bot's name. With a push address set, that much leaves your
network for the push service. Nothing else of a session does: the line a
notification quotes from the session is fetched by the device that shows
it, from the session's machine through its own tunnel, and is not posted
to the push address.

A paired device can read the files of a session's machine, so what a CLI
keeps there in files is within its reach. The list of MCP servers in the
workspace panel takes less than that: a daemon reads the files a CLI keeps
its servers in and sends each server's name and the program it is started
as or the host it is reached at. Arguments, environment, headers and the
rest of an address stay on the machine.

Regular agent turns run without approval or sandbox restrictions imposed by
Weft. Legacy sessions with restricted access require explicit confirmation
before their next unrestricted turn. Run the daemon as a
dedicated, least-privileged OS user. Do not pair an untrusted device.

A paired device can also open a terminal on any machine: a shell
of the user the daemon runs as, with the daemon's environment. That is no
more than it could have an agent do there, and it is everything that user
can do. Pair only devices that are yours. A link that a program in a
terminal writes is opened only when it is a web address, and only once the
app has shown where it leads.

When the model requests of a machine leave through another machine, its
daemon gives its agents an address on `127.0.0.1` in the provider's place.
The address ends in a key that the daemon makes anew every time it starts
and tells only the agents it starts; a request without it is not taken.
Each request goes to the other machine's daemon in a tunnel of the same
kind as every other, as the agent made it, the provider key included. That
daemon puts the provider's address before the request's path and follows
no redirect, so what arrives this way reaches the provider and nothing
else. It sees the requests and the answers that pass through it, as a
proxy on that machine would.

## Client archives

The client requests a snapshot from each online machine over its authenticated
tunnel. The snapshot includes private conversations, uploads, available CLI
history and machine provider settings. It excludes operating system credentials,
login files and pairing keys. Session data must never be sent to the Worker.
The client encrypts the compressed payload and index with AES-256-GCM using
a random salt and a password-derived key. Losing the password loses access.
Keep the latest five completed archives on the client. Recovery uses a fresh
machine enrollment and an empty destination. It does not replace a current
database or an existing native history. Back up working directories separately.

## Document previews

HTML previews use a sandbox with a restrictive content security policy.
Scripts and network resources are disabled. Office previews use embedded
content and never run macros. The viewer decodes documents on the client.
Only open files from sources you trust.
