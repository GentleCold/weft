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
trusted-device approval. Session content, CLI settings, and provider keys belong
on the machines. Clients connect to the machines directly through encrypted
tunnels. A legacy token must never become a cloud device credential.

For cloud devices enrolled before signing was introduced, the Worker
accepts a key binding only with the original token, a valid signature and
an HMAC derived from X25519 with the registered device key and a temporary
Worker key. The HMAC covers the connection challenge, signature, signing
key and relay credential hash. A saved binding cannot be replaced this way.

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
at `/<prefix>/weft/v1`. Control messages use TLS. The Worker is trusted to manage
access and address machines. It sees the index while processing a request.
Persistent records use AES-256-GCM with a deployment secret and fresh
nonces. Protect the Worker account, secret bindings and deployment access.
No session items, bot environment values or model API keys belong in this
index. Machine and client roles have independent credentials. Invitations
expire in ten minutes and work once.

The first client claims the only approval role with a 256-bit deployment
invitation. Other clients can issue invitations. Only the trusted client
can approve or deny requests, revoke other devices, change isolation or
offer the role to another client. Handoff requires signed acceptance by
that client. Transferring trust or revoking a device invalidates pending
invitations. Transfer before uninstalling. Losing the only approval key
means losing device administration on that Hub. Backup recovery keys do
not grant device privileges.

The six digits help compare screens. The signed decision binds the entire
request digest, including the Hub prefix, device keys, role, expiry and
trust generation. A relay upgrade requires a live, authenticated control
connection and the right room and route. A custom domain has one WAF
block rule scoped to the exact host. The random URL prefix filters scans.
URLs may be logged, so the prefix grants no access by itself.

Every control connection, including short device-management operations,
starts with a 256-bit random challenge. The device signs the challenge and
the exact opening request with Ed25519. The Hub accepts one response on
that socket within 18 seconds and matches both the token and the signing
key bound during approval. A copied token cannot register a new key, use
the relay or impersonate the device. Protect the device storage too. Anyone
with both the private device secret and the token can act as the device
until you revoke it.

The signing seed and relay credential use separate domain-separated hashes
of the device secret. The Hub stores only the signing public key and a
relay credential hash. It never receives the private device secret.
A machine listens in its own relay room. Clients and machines exchange
X25519 public keys via the authenticated control connection. A separate
shared secret for each pair authenticates Noise tunnels. A daemon removes
cloud access on loss of the control connection. Roles that only forward
model traffic cannot use the session API. Machine isolation excludes it
from forwarding and project transfers. Agents on the same operating system
account share its privileges. Use separate accounts or machines for
untrusted code.

### Devices and network

The relay sees network addresses, room identifiers, timing and traffic
volume. Requests to public endpoints consume Cloudflare quota. Device credentials and encrypted tunnels
authenticate native connections. Clients protect pairing credentials with
a non-extractable key. Session caches rely on OS storage protection.
Keep old daemon.json files private during export and retire old credentials
once migration is verified.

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

The client streams compressed project snapshots, sessions, uploads,
available native histories and provider settings through encrypted tunnels.
Each copy has a random AES-256-GCM key wrapped by the device key. The
header, index and position of each chunk are authenticated. A recovery
key opens only its matching copy. Store it separately. Losing both the
device storage and the recovery key makes a backup unrecoverable.
The client retains five copies. Pairing credentials and CLI login files
are excluded from settings exports. Project files and Git history can
still contain secrets. Restore only trusted copies.

## Document previews

HTML previews use a sandbox with a restrictive content security policy.
Scripts and network resources are disabled. Office previews use embedded
content and never run macros. The viewer decodes documents on the client.
Only open files from sources you trust.
