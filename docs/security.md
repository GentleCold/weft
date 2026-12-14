# Network and security

How the parts reach each other, what is encrypted, what the relay and a
proxy see, and what an outsider can do.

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
is lost, stop each affected primary, run `weft-hub token --new` there and
replace any standby credentials before restarting. The old token can no
longer connect. Then join every daemon again
(`weftd --token <new token>`) and pair every device again.

On a machine other people log into, the local ports are open to them, and
so is anything else on `127.0.0.1`. The token still guards both.

A pairing code hands the token to the device that redeems it. Until it is
used or runs out, keep the code and its QR code to yourself. The phone app
asks for the camera to read that QR code and for nothing else: it looks
through the camera's pictures on the device and keeps none.

The token is stored unencrypted in the app's local storage, in the hub's
database and in the daemon's `daemon.json`. The app also keeps, unencrypted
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
