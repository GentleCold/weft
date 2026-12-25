use super::*;
use crate::{reader, Args, Command};
use clap::Parser;
use curve25519_dalek::montgomery::MontgomeryPoint;
use weft_proto::ThreadRevision;

pub(crate) fn fixture() -> (RemoteTicket, RemoteAction) {
    let action = RemoteAction {
        reference: false,
        use_defaults: None,
        provider: None,
        model: None,
        effort: None,
        nonce: "f".repeat(32),
        argv: vec!["printf".into(), "hello\n世界".into()],
        title: String::new(),
        prompt: String::new(),
    };
    let ticket = RemoteTicket {
        request: RemoteRequest {
            request_id: "job".into(),
            from: "a".into(),
            to: "b".into(),
            source: ThreadRevision {
                id: "s".into(),
                run_id: "run".into(),
                archive_seen: 4,
            },
            turn: "turn".into(),
            kind: RemoteKind::Exec,
            digest: digest(&action),
            project: None,
            preset: None,
        },
        directory: Some("directory".into()),
        preset_id: None,
        preset: None,
        machine: "destination".into(),
        project: None,
        challenge: weft_common::new_id(),
    };
    (ticket, action)
}

#[test]
fn saved_commands_do_not_implicitly_attach_a_thread_index() {
    let stored = serde_json::json!({"nonce":"n","argv":["pwd"],"title":"","prompt":""});
    let mut action: RemoteAction = serde_json::from_value(stored).unwrap();
    assert!(!action.reference);
    let plain = digest(&action);
    action.reference = true;
    assert_ne!(plain, digest(&action));
    let linked = digest(&action);
    action.provider = Some("lab".into());
    assert_ne!(linked, digest(&action));
}

#[test]
fn action_and_shape_must_match_the_approval() {
    let (mut ticket, mut action) = fixture();
    let r = &mut ticket.request;
    assert!(validate(r, &action).is_ok());
    action.argv[0] = "other".into();
    assert!(validate(r, &action).is_err());
    r.digest = digest(&action);
    r.kind = RemoteKind::Projects;
    assert!(validate(r, &action).is_err());
    action.argv.clear();
    action.title = "a task".into();
    r.kind = RemoteKind::Create;
    r.digest = digest(&action);
    assert!(validate(r, &action).is_ok());
    action.use_defaults = Some(true);
    assert!(validate(r, &action).is_err());
    r.digest = digest(&action);
    assert!(validate(r, &action).is_ok());
    action.provider = Some("explicit".into());
    r.digest = digest(&action);
    assert!(validate(r, &action).is_err());
    action.provider = None;
    action.nonce = weft_common::new_id();
    assert!(validate(r, &action).is_err());
    action.prompt = "review".into();
    r.digest = digest(&action);
    assert!(validate(r, &action).is_err());
    action.prompt.clear();
    action.reference = true;
    r.digest = digest(&action);
    assert!(validate(r, &action).is_err());
}

#[test]
fn only_one_delivery_per_ticket_and_no_replay_across_challenges() {
    let (mut ticket, action) = fixture();
    let control = Control::new([4; 32]);
    let peer = Endpoint {
        room: "room".into(),
        public_key: relay::hex(MontgomeryPoint::mul_base_clamped([3; 32]).as_bytes()),
        isolated: false,
    };
    let source = PeerMachine {
        id: "a".into(),
        name: "source".into(),
        version: None,
        online: true,
    };
    control.peers("b".into(), vec![source.clone()]);
    control.route("b", ticket.clone(), None, peer.clone());
    assert!(control.keys().is_empty());
    control.route("b", ticket.clone(), Some(RemoteScope::Once), peer.clone());
    let route = control.jobs.lock().unwrap().receiving["job"].clone();
    let keys = control.keys();
    assert_eq!(keys.len(), 1);
    route.accepted.set(action.clone()).unwrap();
    assert!(route.accepted.set(action).is_err());
    assert!(control.creation("job", "s").is_none());
    assert!(control.keys().is_empty());
    control.close("job", "revoked".into());
    assert!(*route.stopped.borrow());
    assert!(control.keys().is_empty());
    ticket.challenge = weft_common::new_id();
    control.route("b", ticket.clone(), Some(RemoteScope::Once), peer.clone());
    assert_eq!(control.keys().len(), 1);
    assert_ne!(control.keys(), keys);
    control.clear();
    control.route("b", ticket.clone(), Some(RemoteScope::Once), peer.clone());
    assert!(control.keys().is_empty());
    control.peers("b".into(), vec![source]);
    ticket.request.kind = RemoteKind::Create;
    control.route("b", ticket, Some(RemoteScope::Thread), peer);
    assert!(control.keys().is_empty());
}

#[test]
fn local_and_remote_proposals_require_explicit_argument_boundaries() {
    let parse = |args: &[&str]| {
        Args::try_parse_from(
            ["weftd", "workspace"]
                .into_iter()
                .chain(args.iter().copied()),
        )
    };
    let cli = parse(&[
        "--turn",
        "current",
        "exec",
        "machine",
        "--project",
        "Workshop",
        "--",
        "tool",
        "a b",
        "--turn",
        "unchanged",
    ])
    .unwrap();
    let Some(Command::Workspace {
        turn,
        command: reader::Command::Propose(reader::Action::Exec { project, argv, .. }),
    }) = cli.command
    else {
        panic!()
    };
    assert_eq!(turn.as_deref(), Some("current"));
    assert_eq!(argv, ["tool", "a b", "--turn", "unchanged"]);
    assert_eq!(project, "Workshop");
    assert!(parse(&["exec", "machine", "--", "tool"]).is_err());
    assert!(parse(&["exec", "machine", "--project", "Workshop", "tool"]).is_err());
    assert!(parse(&["machines"]).is_ok());
    assert!(parse(&["switch"]).is_err());
    assert!(parse(&["switch", "--project", "Demo", "--list"]).is_ok());
    assert!(parse(&["switch", "--worktree", "feat/test"]).is_ok());
    assert!(parse(&["switch", "--root"]).is_ok());
    assert!(parse(&["switch", "--root", "--worktree", "feat/test"]).is_err());
    assert!(parse(&["switch", "--project", "Demo", "--machine", "remote"]).is_err());
    assert!(parse(&["delete"]).is_err());
    assert!(parse(&["delete", "target", "extra"]).is_err());
    for purge in [false, true] {
        let mut args = vec!["delete", "target"];
        if purge {
            args.push("--purge");
        }
        assert!(matches!(
            parse(&args).unwrap().command,
            Some(Command::Workspace {
                command: reader::Command::Propose(reader::Action::Delete { purge: flag, .. }),
                ..
            }) if flag == purge
        ));
    }
    assert!(parse(&["note", "--version", "2"]).is_err());
    assert!(parse(&["projects", "--machine", "device"]).is_ok());
    let create = ["create", "--title", "title"];
    assert!(parse(&[&create[..], &["--prompt", "task"]].concat()).is_err());
    assert!(parse(&[&create[..], &["--reference"]].concat()).is_err());
    assert!(parse(&create).is_ok());
    assert!(parse(&["fork", "--title", "x", "--prompt", "y"]).is_err());
    assert!(parse(&[&create[..], &["--harness", "agy", "--account"]].concat()).is_ok());
    assert!(parse(&[&create[..], &["--provider", "local", "--account"]].concat()).is_err());
    assert!(parse(&[&create[..], &["--harness", "unknown"]].concat()).is_err());
    assert!(parse(&[&create[..], &["--worktree", "branch"]].concat()).is_ok());
    let remote = [&create[..], &["--machine", "b"]].concat();
    assert!(parse(&remote).is_err());
    let remote = [remote.as_slice(), &["--project", "dir"]].concat();
    assert!(parse(&remote).is_ok());
    assert!(parse(&[remote.as_slice(), &["--worktree", "branch"]].concat()).is_err());
}

#[test]
fn ambiguous_and_offline_targets_are_never_selected_implicitly() {
    let control = Control::new([4; 32]);
    let peer = |id: &str, online| PeerMachine {
        id: id.into(),
        name: "Birch".into(),
        version: Some("0.1.29".into()),
        online,
    };
    control.peers("source".into(), vec![peer("b", true), peer("c", false)]);
    assert!(control
        .target("Birch")
        .unwrap_err()
        .to_string()
        .contains("Ambiguous"));
    assert_eq!(control.target("b").unwrap().1.id, "b");
    assert!(control
        .target("c")
        .unwrap_err()
        .to_string()
        .contains("offline"));
    control.clear();
    assert!(control.target("b").is_err());
}
