use super::*;
use crate::node::Node;
use axum::extract::ws::{Message, WebSocket};
use weft_common::serve::frame;
use weft_proto::Registration;

// Retire launch authority even on a dropped tunnel, timeout or task abort.
// Keep the accepted action on the route to reject any subsequent packet.
struct Active<'a>(&'a Route);

impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.stopped.send_replace(true);
    }
}

pub async fn serve(mut socket: WebSocket, node: &Node, packet: Packet) -> Result<()> {
    let Packet::AgentJob {
        protocol,
        job,
        token,
        action,
    } = packet;
    let config = node.config();
    let control = &config
        .reader
        .as_ref()
        .context("no reader")?
        .network
        .access
        .remote;
    let route = control
        .jobs
        .lock()
        .unwrap()
        .receiving
        .get(&job)
        .cloned()
        .context("missing ticket")?;
    let ticket = &route.ticket;
    let request = &ticket.request;
    ensure!(
        protocol == PROTOCOL_VERSION
            && *node.clock.online.borrow()
            && weft_common::same(&token, &route.token)
            && route.scope.is_some()
            && route.admissible(),
        "invalid agent ticket"
    );
    validate(request, &action)?;
    ensure!(
        route.accepted.set(action.clone()).is_ok(),
        "ticket already used"
    );
    let active = Active(&route);
    let _activity = weft_common::release::ACTIVITY.try_read()?;
    let slot = control.slots.try_acquire();
    let mut stop = route.stopped.subscribe();
    let operation = async {
        ensure!(slot.is_ok(), "Destination busy.");
        let mut claimed = route.claimed.subscribe();
        control
            .outgoing
            .send(DaemonToHub::ClaimRemote {
                job: job.clone(),
                challenge: ticket.challenge.clone(),
            })
            .map_err(|_| anyhow::anyhow!("Hub unavailable."))?;
        timeout(Duration::from_secs(8), claimed.wait_for(|ok| *ok))
            .await
            .context("Approval not confirmed. Nothing started.")??;
        ensure!(!*route.stopped.borrow(), "Access revoked.");
        if request.kind == RemoteKind::Projects {
            let projects = serde_json::to_value(&node.config().projects)?;
            ensure!(
                serde_json::to_vec(&projects)?.len() <= 96 << 10,
                "Project list too large."
            );
            return Ok(projects);
        }
        let project = ticket.project.as_ref().context("missing project")?;
        let directory = crate::worktree::identity(&project.cwd)
            .await
            .map_err(anyhow::Error::msg)?;
        ensure!(
            node.config().projects.contains(project)
                && !*route.stopped.borrow()
                && ticket.directory.as_ref() == Some(&directory_key(&directory)?),
            "Destination changed."
        );
        if request.kind == RemoteKind::Exec {
            return execute::run(&project.cwd, &directory, &action.argv).await;
        }
        let preset_id = ticket.preset_id.clone().context("missing preset")?;
        let current = node.config();
        let defaults = current
            .thread_defaults
            .iter()
            .find(|s| s.preset_id == preset_id);
        let selection = crate::session::proposal::selection(
            &current,
            preset_id,
            defaults.filter(|_| action.use_defaults == Some(true)),
            action.provider.as_deref(),
            action.model.as_deref(),
            action.effort.as_deref(),
        )?;
        let mut registered = route.registered.subscribe();
        let creation = crate::agenda::Creation {
            issued: config.archive_serial,
            enrollment: node.store().enrollment.to_string(),
            directory,
            root: project.cwd.clone(),
            registration: Registration {
                selection,
                remote: Some(ticket.challenge.clone()),
                id: job.clone(),
                retire: false,
                source: request.source.id.clone(),
                run_id: request.source.run_id.clone(),
                archive_seen: request.source.archive_seen,
                project_id: project.id.clone(),
                cwd: project.cwd.clone(),
                worktree: None,
            },
            prompt: String::new(),
        };
        let meta = crate::store::Meta {
            title: action.title,
            creation: Some(Box::new(creation)),
            ..Default::default()
        };
        let (done, saved) = tokio::sync::oneshot::channel();
        node.store().copy(
            &request.source.id,
            crate::store::Target::proposed(job.clone()),
            0,
            vec![],
            meta,
            done,
        );
        saved.await?.map_err(anyhow::Error::msg)?;
        let _ = node.store().agenda.send(Some(job.clone()));
        registered.wait_for(|ok| *ok).await?;
        Ok(serde_json::json!({"id":job, "status":"registered"}))
    };
    timeout(
        Duration::from_secs(8),
        socket.send(frame(&Response::Running)?),
    )
    .await??;
    let mut operation = Box::pin(operation);
    let deadline = tokio::time::sleep(Duration::from_secs(if request.kind == RemoteKind::Create {
        40
    } else {
        300
    }));
    tokio::pin!(deadline);
    let result = loop {
        tokio::select! {
            biased;
            _ = stop.wait_for(|stopped| *stopped) => return Ok(()),
            _ = &mut deadline => break if request.kind == RemoteKind::Create {
                Response::Unconfirmed("Thread registration not confirmed.".into())
            } else {
                Response::Failed("Time limit reached. Earlier changes may remain.".into())
            },
            incoming = timeout(Duration::from_secs(20), socket.recv()) => {
                if !matches!(incoming, Ok(Some(Ok(Message::Ping(_) | Message::Pong(_))))) { return Ok(()) }
            }
            outcome = &mut operation => break match outcome {
                Ok(value) => Response::Result(value),
                Err(error) => Response::Failed(error.to_string()),
            }
        }
    };
    drop(operation);
    drop(slot);
    // Creation must stop before reporting a timeout. The stop channel
    // also signals retirement, so keep it separate from result delivery.
    drop(active);
    timeout(Duration::from_secs(8), socket.send(frame(&result)?)).await??;
    // The relay bridge may still be draining a fragmented response.
    // Let the source close first.
    let _ = timeout(Duration::from_secs(8), socket.recv()).await;
    Ok(())
}
