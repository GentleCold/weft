//! A thread can span several native histories. Each checkpoint belongs to
//! the run that produced it, including after a fork through an old reply.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context, Result};
use weft_proto::{Cli, Item, ItemBody};

use super::{
    ensure_dir, environment_root, home_id,
    install::{Histories, Position},
    native::NativeGroup,
    native_root, Config, Created, Meta, Missing, Points, Stats,
};
use crate::{
    agent::{home_key, Origin},
    session::runs::Part,
    workspace::expand_home,
};

type Group = (Cli, PathBuf, Option<String>);

#[derive(Default)]
pub(super) struct Groups {
    pub groups: HashMap<Group, NativeGroup>,
}

fn private_root(homes: &Path, id: &str, cli: Cli) -> Result<PathBuf> {
    ensure!(
        id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid history home"
    );
    let key = home_key(cli).context("unexpected private home")?;
    let env = BTreeMap::from([(
        key.to_owned(),
        homes.join(id).to_string_lossy().into_owned(),
    )]);
    native_root(cli, homes, &env)
}

fn source(config: &Config, part: &Part) -> Result<Group> {
    let cli = part.location.cli;
    if let Some(id) = &part.history {
        let homes = config.data_dir.join("restored-homes");
        let root = private_root(&homes, id, cli)?;
        return Ok((
            cli,
            root,
            Some(home_id(
                home_key(cli).unwrap(),
                &homes.join(id).to_string_lossy(),
            )),
        ));
    }
    let cwd = expand_home(&part.location.cwd);
    let (path, home) = environment_root(config, part.env_id.as_deref(), cli, &cwd)?;
    Ok((cli, path, home))
}

fn bounds(start: u64, end: u64, length: usize) -> Result<()> {
    ensure!(
        start < end && end <= length as u64,
        "invalid thread timeline"
    );
    Ok(())
}

impl Groups {
    pub fn collect(
        &mut self,
        config: &Config,
        current: Group,
        meta: &mut Meta,
        points: &mut Points,
        items: &[Item],
        context: (&HashSet<String>, &mut Stats),
    ) -> Result<Option<Missing>> {
        let (owned, stats) = context;
        let size = points.len();
        let mut missing = false;
        let mut private = false;
        let mut select = |group: Result<Group>,
                          run: &mut Meta,
                          marks: &mut Points,
                          slice: &[Item]| {
            // A model-only switch can continue an existing private history.
            // Only a prompt known to have started fresh clears that boundary.
            for item in slice {
                match &item.body {
                    ItemBody::User { .. } if marks.get(&item.ord) == Some(&None) => private = false,
                    ItemBody::Question { questions, .. } if questions.iter().any(|q| q.secret) => {
                        private = true
                    }
                    _ => {}
                }
                if private {
                    marks.remove(&item.ord);
                }
            }
            let has_native = run.cli_session.is_some() || run.origin.is_some();
            if has_native || marks.values().any(Option::is_some) {
                if let Ok(key) = group {
                    self.groups
                        .entry(key)
                        .or_insert_with_key(|(cli, root, _)| NativeGroup::scan(*cli, root.clone()))
                        .include(run, marks, private, owned, stats);
                } else {
                    marks.retain(|_, point| point.is_none());
                    run.cli_session = None;
                    run.origin = None;
                    run.checkpoint = None;
                    run.mark = None;
                    stats.skipped += 1;
                }
            }
            has_native && run.cli_session.is_none() && run.origin.is_none()
        };
        let mut start = 0;
        let mut remaining = std::mem::take(points);
        for part in &mut meta.timeline.parts {
            let end = part.location.end;
            bounds(start, end, items.len())?;
            let next = remaining.split_off(&end);
            let mut run = Meta {
                cli_session: part.native.take(),
                origin: part.origin.take(),
                mark: part.mark.take(),
                checkpoint: part.checkpoint.take(),
                ..Default::default()
            };
            let group = source(config, part);
            part.history = group.as_ref().ok().and_then(|(_, _, home)| home.clone());
            missing |= select(
                group,
                &mut run,
                &mut remaining,
                &items[start as usize..end as usize],
            );
            part.native = run.cli_session;
            part.origin = run.origin;
            part.mark = run.mark;
            part.checkpoint = run.checkpoint;
            points.extend(remaining);
            remaining = next;
            start = end;
        }
        let lost = select(Ok(current), meta, &mut remaining, &items[start as usize..]);
        points.append(&mut remaining);
        Ok(if lost {
            Some(Missing::Continuation)
        } else if missing || size != points.len() {
            Some(Missing::Rewind)
        } else {
            None
        })
    }
}

pub(super) struct Install<'a, 'b> {
    pub histories: &'a mut Histories,
    pub homes: &'a Path,
    pub created: &'a mut Created<'b>,
    pub project: bool,
    pub digest: &'a str,
}

impl Install<'_, '_> {
    pub fn thread(
        &mut self,
        id: &str,
        active: (Cli, Option<String>, &Path, Option<String>),
        meta: &mut Meta,
        points: &Points,
        length: usize,
    ) -> Result<()> {
        let (cli, home, destination, env_id) = active;
        let mut start = 0;
        for (index, part) in meta.timeline.parts.iter_mut().enumerate() {
            let end = part.location.end;
            bounds(start, end, length)?;
            let previous = part.location.cli;
            let original = part.history.take();
            // Former environments are never installed as active presets.
            // Keep their histories in a private, credential-free directory.
            part.env_id = None;
            let root = if previous == cli && original == home && !part.location.cwd.is_empty() {
                part.env_id.clone_from(&env_id);
                destination.to_owned()
            } else if let Some(key) = &original {
                let name = if self.project {
                    home_id(self.digest, key)
                } else {
                    key.clone()
                };
                let root = private_root(self.homes, &name, previous)?;
                ensure_dir(self.homes, self.created)?;
                part.history = Some(name);
                root
            } else {
                native_root(previous, &expand_home(&part.location.cwd), &BTreeMap::new())?
            };
            self.histories.link(
                id,
                (previous, original, &root),
                Position::Run(index),
                part.native.as_deref(),
                part.origin.as_ref(),
                points.range(start..end),
            )?;
            start = end;
        }
        ensure!(
            points
                .keys()
                .next_back()
                .is_none_or(|ord| *ord < length as u64),
            "invalid thread checkpoint"
        );
        self.histories.link(
            id,
            (cli, home, destination),
            Position::Live,
            meta.cli_session.as_deref(),
            meta.origin.as_ref(),
            points.range(start..),
        )
    }
}

impl Histories {
    fn link<'a>(
        &mut self,
        id: &str,
        group: (Cli, Option<String>, &Path),
        position: Position,
        native: Option<&str>,
        origin: Option<&Origin>,
        points: impl Iterator<Item = (&'a u64, &'a Option<Origin>)>,
    ) -> Result<()> {
        let (cli, home, root) = group;
        let mut require = |session: &str, at: Option<&str>, part: Position| -> Result<()> {
            ensure!(
                cli == Cli::Agy || at.is_some(),
                "unbounded history in archive"
            );
            self.require((cli, home.clone(), session.into()), root, id, at, part);
            Ok(())
        };
        if let Some(point) = origin {
            ensure!(
                native.is_none() || cli == Cli::Agy,
                "unbounded continuation"
            );
            require(&point.session, point.at.as_deref(), position)?;
        } else if let Some(session) = native {
            require(session, None, position)?;
        }
        for (ord, point) in points {
            if let Some(point) = point {
                require(&point.session, point.at.as_deref(), Position::Point(*ord))?;
            }
        }
        Ok(())
    }
}
