import type { RemoteTicket } from "../proto";

// A reply must correspond to the exact card, even if the caller replaces
// a job ID. Keep this encoding shared with the Worker.
export function binding(ticket: RemoteTicket) {
  const { challenge, request: r, project, preset_id, preset, machine } = ticket;
  return JSON.stringify([challenge, r.request_id, r.from, r.to, r.source.id, r.source.run_id,
    r.source.archive_seen, r.turn, r.kind, r.digest, r.project, r.preset, machine,
    project?.id, project?.name, project?.cwd, ticket.directory, preset_id, preset]);
}
