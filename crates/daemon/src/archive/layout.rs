//! Logical roots, filesystem aliases and linked working directories. Only
//! this machine chooses the final paths; source strings are lookup keys.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use weft_proto::HistoryLink;

use crate::{
    session::{runs::Timeline, Config},
    store,
    workspace::expand_home,
};

const INVALID: &str = "invalid project layout";
const MAX: usize = 1024;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Checkout {
    pub parent: usize,
    pub branch: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Layout {
    pub folders: Vec<Option<Checkout>>,
    pub(super) names: BTreeMap<String, usize>,
    // Only ambiguous project copies need an explicit source-to-folder binding.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    bindings: BTreeMap<String, (String, usize)>,
    // Saved in the local installation receipt. Old receipts always used
    // the branch leaf, including on hosts that accept Windows punctuation.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    portable: BTreeSet<usize>,
}

pub(super) struct Source {
    pub layout: Layout,
    pub paths: Vec<PathBuf>,
}

// Weft may be opened on a subdirectory of the original repository.
// The same suffix follows the worktree name on disk.
pub(super) fn owner(
    recorded: &Path,
    resolved: &Path,
    projects: &HashMap<PathBuf, usize>,
) -> Result<Option<usize>> {
    // A project installed inside a linked checkout has an enclosing Git
    // marker. Prefer its own direct checkout boundary. The packer still
    // requires a matching installation receipt or verified Git ownership.
    if let Some(home) = recorded.parent().filter(|p| p.ends_with(".weft/worktrees")) {
        let base = home.parent().and_then(Path::parent).context(INVALID)?;
        let project = base.canonicalize()?;
        if let Some(&parent) = projects.get(&project) {
            ensure!(
                project.join(recorded.strip_prefix(base)?) == resolved,
                INVALID
            );
            return Ok(Some(parent));
        }
    }
    let (repo, suffix) = if let Some(found) = crate::worktree::checkout_location(recorded) {
        found
    } else {
        // A restored plain snapshot uses one directory below the home.
        let Some(home) = recorded
            .ancestors()
            .find(|p| p.ends_with(".weft/worktrees"))
        else {
            return Ok(None);
        };
        let mut parts = recorded.strip_prefix(home)?.components();
        ensure!(parts.next().is_some(), INVALID);
        (
            home.parent().and_then(Path::parent).context(INVALID)?,
            parts.as_path(),
        )
    };
    let root = repo.canonicalize()?;
    let Some(&parent) = projects.get(&root.join(suffix)) else {
        return Ok(None);
    };
    // An alias of the selected repository is allowed. Reject redirection
    // below that repository before including any checkout files.
    ensure!(root.join(recorded.strip_prefix(repo)?) == resolved, INVALID);
    Ok(Some(parent))
}

impl Source {
    pub fn scan(
        db: &Connection,
        config: &Config,
        roots: &[String],
        selection: Option<&[HistoryLink]>,
    ) -> Result<Self> {
        if let Some([link]) = selection.filter(|s| super::thread_only(Some(s))) {
            let spec = config.sessions.get(&link.source).context(INVALID)?;
            ensure!(roots == std::slice::from_ref(&spec.root), INVALID);
            let mut layout = Layout::default();
            layout.folders.push(None);
            // The destination chooses the checkout. Keep earlier references
            // to other projects detached and never walk the file tree.
            for cwd in [&spec.root, &spec.cwd] {
                layout.names.insert(cwd.clone(), 0);
                if let Ok(path) = expand_home(cwd).canonicalize() {
                    layout.names.insert(path.to_string_lossy().into_owned(), 0);
                }
            }
            return Ok(Self {
                layout,
                paths: Vec::new(),
            });
        }
        let selected = selection.map(|links| {
            links
                .iter()
                .map(|l| l.source.as_str())
                .collect::<HashSet<_>>()
        });
        let include = |id: &str| selected.as_ref().is_none_or(|ids| ids.contains(id));
        let mut branches = BTreeMap::new();
        let mut historical = Vec::new();
        for (id, spec) in &config.sessions {
            if !include(id) {
                continue;
            }
            if let Some(branch) = &spec.worktree {
                if branches.get(&spec.cwd).is_none_or(|old| branch < old) {
                    branches.insert(spec.cwd.clone(), branch.clone());
                }
            }
        }
        let current: HashSet<_> = branches.keys().cloned().collect();
        let mut stmt = db.prepare("SELECT id,timeline FROM sessions WHERE timeline != '{}'")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if !include(&id) || !config.sessions.contains_key(&id) {
                continue;
            }
            let timeline: Timeline = store::json_field(row, 1)?;
            timeline.ready().map_err(anyhow::Error::msg)?;
            for (cwd, branch) in timeline.locations() {
                if let Some(branch) = branch {
                    branches
                        .entry(cwd.to_owned())
                        .or_insert_with(|| branch.to_owned());
                } else {
                    historical.push(cwd.to_owned());
                }
            }
        }

        let mut layout = Layout::default();
        let linked: HashSet<_> = branches
            .keys()
            .filter_map(|s| expand_home(s).canonicalize().ok())
            .collect();
        let mut paths = Vec::new();
        let mut known = HashMap::new();
        for root in roots {
            let path = expand_home(root).canonicalize()?;
            if linked.contains(&path) && !config.projects.iter().any(|p| p.cwd == *root) {
                continue;
            }
            let pos = *known.entry(path.clone()).or_insert_with(|| {
                layout.folders.push(None);
                paths.push(path);
                paths.len() - 1
            });
            layout.names.insert(root.clone(), pos);
        }
        // History can contain a different directory for a branch in use
        // today. for_project resolves the first matching checkout.
        let mut branches: Vec<_> = branches.into_iter().collect();
        branches.sort_by_key(|(cwd, _)| !current.contains(cwd));
        for (cwd, branch) in branches {
            let recorded = expand_home(&cwd);
            let Ok(path) = recorded.canonicalize() else {
                continue;
            };
            let Some(parent) = owner(&recorded, &path, &known)? else {
                // Earlier runs can belong to a different project. Copying a
                // single project never grants access to that other checkout.
                continue;
            };
            if !current.contains(&cwd)
                && tokio::runtime::Handle::current()
                    .block_on(crate::worktree::historical_group(&paths[parent], &path))
                    .map_err(anyhow::Error::msg)?
            {
                // A restored folder can still hold drafts beside a newer
                // checkout. Do not silently detach that installation.
                let candidate = super::directory(&cwd)?;
                ensure!(
                    candidate.0 == path
                        && super::restored_checkouts(&config.data_dir, &[candidate])?.is_empty(),
                    "a restored checkout now contains another worktree"
                );
                continue;
            }
            let pos = if let Some(&at) = known.get(&path) {
                at
            } else {
                let at = paths.len();
                layout.folders.push(Some(Checkout { parent, branch }));
                known.insert(path.clone(), at);
                paths.push(path);
                at
            };
            layout.names.insert(cwd, pos);
        }
        for (path, index) in &known {
            layout
                .names
                .insert(path.to_string_lossy().into_owned(), *index);
        }
        for cwd in historical.into_iter().chain(roots.iter().cloned()) {
            if let Some(pos) = expand_home(&cwd)
                .canonicalize()
                .ok()
                .and_then(|p| known.get(&p))
            {
                layout.names.insert(cwd, *pos);
            }
        }
        ensure!(
            paths.len() <= MAX && roots.iter().all(|p| layout.names.contains_key(p)),
            INVALID
        );
        if let Some(links) = selection {
            for link in links {
                let spec = config.sessions.get(&link.source).context(INVALID)?;
                let folder = layout.at(&spec.cwd)?;
                if layout.for_project(link).ok() != Some(folder) {
                    // The same directory can have two recorded branches after
                    // a rename, or a branch can have moved to another directory.
                    let branch = link.worktree.as_ref().context(INVALID)?;
                    ensure!(
                        layout.folders[folder]
                            .as_ref()
                            .is_some_and(|t| t.parent == 0),
                        INVALID
                    );
                    layout
                        .bindings
                        .insert(link.source.clone(), (branch.clone(), folder));
                }
            }
        }
        Ok(Self { layout, paths })
    }
}

impl Layout {
    pub fn at(&self, name: &str) -> Result<usize> {
        self.names
            .get(name)
            .copied()
            .filter(|i| *i < self.folders.len())
            .context(INVALID)
    }

    pub fn relocate(&self, name: &str, paths: &[PathBuf]) -> String {
        self.names
            .get(name)
            .and_then(|i| paths.get(*i))
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    pub fn relocate_thread(&self, meta: &mut store::Meta, paths: &[PathBuf]) -> Result<()> {
        meta.timeline.ready().map_err(anyhow::Error::msg)?;
        if let Some(note) = &mut meta.side {
            note.cwd = self.relocate(&note.cwd, paths);
        }
        for part in &mut meta.timeline.parts {
            let loc = &mut part.location;
            let tree = self
                .names
                .get(&loc.cwd)
                .and_then(|i| self.folders[*i].as_ref());
            loc.cwd = self.relocate(&loc.cwd, paths);
            loc.root = tree.map_or_else(
                || loc.cwd.clone(),
                |t| paths[t.parent].to_string_lossy().into_owned(),
            );
            // A checkout may have been renamed or switched to a different
            // branch since this run. Only the directory is being relocated.
            if tree.is_none() {
                loc.worktree = None;
            }
        }
        meta.timeline.empty.retain_mut(|(cwd, _)| {
            if self
                .names
                .get(cwd)
                .is_none_or(|i| self.folders[*i].is_none())
            {
                return false;
            }
            *cwd = self.relocate(cwd, paths);
            true
        });
        Ok(())
    }

    pub fn for_project(&self, link: &HistoryLink) -> Result<usize> {
        let Some(branch) = &link.worktree else {
            return Ok(0);
        };
        if let Some((name, folder)) = self.bindings.get(&link.source) {
            ensure!(
                name == branch
                    && matches!(self.folders.get(*folder), Some(Some(t)) if t.parent == 0),
                INVALID
            );
            return Ok(*folder);
        }
        self.folders
            .iter()
            .position(|tree| {
                tree.as_ref()
                    .is_some_and(|t| t.parent == 0 && t.branch == *branch)
            })
            .context(INVALID)
    }

    // Only the receiver chooses local names. A previous Hub only accepts
    // branch leaves. Reject incompatible copies before installing any files.
    pub(super) fn plan_names(&mut self, supported: bool) -> Result<()> {
        ensure!(self.folders.len() <= MAX, INVALID);
        self.portable.clear();
        let mut names = HashSet::new();
        for tree in self.folders.iter().flatten() {
            let name = crate::worktree::leaf(&tree.branch);
            ensure!(
                !name.is_empty() && !name.starts_with('.') && !name.contains(['\\', ':', '\0']),
                INVALID
            );
            if name.len() > 255
                || name.contains(['|', '<', '>', '"', '*', '?'])
                || !super::safe_name(&name)
                || !names.insert((tree.parent, name.to_lowercase()))
            {
                self.portable.insert(tree.parent);
            }
        }
        ensure!(
            supported || self.portable.is_empty() && self.bindings.is_empty(),
            "Update the Hub before copying projects with alternate checkout names."
        );
        Ok(())
    }

    pub fn paths(&self, base: &Path, project: bool) -> Result<Vec<PathBuf>> {
        ensure!(
            self.folders.len() <= MAX && self.names.values().all(|i| *i < self.folders.len()),
            INVALID
        );
        let mut paths: Vec<PathBuf> = Vec::new();
        let mut unique = HashSet::new();
        for (pos, tree) in self.folders.iter().enumerate() {
            let path = if let Some(tree) = tree {
                ensure!(
                    tree.parent < pos && self.folders[tree.parent].is_none(),
                    INVALID
                );
                let name = if self.portable.contains(&tree.parent) {
                    use sha2::{Digest, Sha256};
                    let hash = weft_common::relay::hex(&Sha256::digest(tree.branch.as_bytes()));
                    let name = format!("weft-{hash}");
                    if unique.contains(&paths[tree.parent].join(".weft/worktrees").join(&name)) {
                        format!("{name}-{pos}")
                    } else {
                        name
                    }
                } else {
                    crate::worktree::leaf(&tree.branch)
                };
                ensure!(super::safe_name(&name) && name.len() <= 255, INVALID);
                paths[tree.parent]
                    .join(".weft")
                    .join("worktrees")
                    .join(name)
            } else if project {
                ensure!(pos == 0, INVALID);
                base.to_owned()
            } else {
                base.join(format!("project-{}", pos + 1))
            };
            ensure!(unique.insert(path.clone()), INVALID);
            paths.push(path);
        }
        ensure!(!project || !paths.is_empty(), INVALID);
        Ok(paths)
    }
}

#[cfg(unix)]
#[test]
fn rejects_redirected_checkout_paths_even_within_one_repository() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let home = root.join(".weft/worktrees");
    let real = home.join("custom/project");
    std::fs::create_dir_all(&real).unwrap();
    std::os::unix::fs::symlink(home.join("custom"), home.join("topic")).unwrap();
    std::fs::create_dir(root.join(".git")).unwrap();
    let grouped = home.join("features/.weft/worktrees/search");
    std::fs::create_dir_all(grouped.join("project")).unwrap();
    std::fs::write(grouped.join(".git"), "gitdir: example").unwrap();
    let nested = grouped.join("project");
    let projects = HashMap::from([(root.join("project"), 0)]);
    assert_eq!(owner(&nested, &nested, &projects).unwrap(), Some(0));
    let redirected = home.join("topic/project");
    assert_eq!(owner(&real, &real, &projects).unwrap(), Some(0));
    let destination = redirected.canonicalize().unwrap();
    assert!(owner(&redirected, &destination, &projects).is_err());
    let unrelated = HashMap::from([(root.join("other"), 0)]);
    assert_eq!(owner(&redirected, &destination, &unrelated).unwrap(), None);
}

#[test]
fn installed_project_inside_a_linked_checkout_owns_its_plain_directory() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let outer = root.join(".weft/worktrees/outer");
    let project = outer.join("copy");
    let plain = project.join(".weft/worktrees/draft");
    std::fs::create_dir_all(&plain)?;
    std::fs::create_dir(root.join(".git"))?;
    std::fs::write(outer.join(".git"), "gitdir: example")?;
    let projects = HashMap::from([(project, 0)]);
    assert_eq!(owner(&plain, &plain, &projects)?, Some(0));
    assert!(owner(&plain, &outer, &projects).is_err());
    Ok(())
}

#[test]
fn project_copy_maps_both_names_of_a_shared_checkout() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let shared = root.join(".weft/worktrees/shared");
    std::fs::create_dir_all(&shared).unwrap();
    let mut config = Config::default();
    let db = Connection::open_in_memory().unwrap();
    db.execute("CREATE TABLE sessions(id,timeline)", [])
        .unwrap();
    let mut links = Vec::new();
    for branch in ["old", "new"] {
        config.sessions.insert(
            branch.into(),
            serde_json::from_value(serde_json::json!({
                "id":branch, "run_id":"run", "project_id":"project", "preset_id":"preset",
                "root":root, "cwd":shared, "worktree":branch, "archived":false
            }))
            .unwrap(),
        );
        links.push(
            serde_json::from_value(serde_json::json!({
                "source":branch, "target":branch, "run_id":"run", "project_id":"project",
                "preset_id":"preset", "worktree":branch, "cli":"codex"
            }))
            .unwrap(),
        );
    }
    let source = Source::scan(
        &db,
        &config,
        &[root.to_string_lossy().into_owned()],
        Some(&links),
    )
    .unwrap();
    assert_eq!(source.paths, [root, shared]);
    let layout: Layout =
        serde_json::from_slice(&serde_json::to_vec(&source.layout).unwrap()).unwrap();
    for link in links {
        assert_eq!(layout.for_project(&link).unwrap(), 1);
    }
}

#[test]
fn distinct_checkout_names_survive_restore_and_project_copy() {
    let mut layout = Layout::default();
    layout.folders.push(None);
    for branch in ["topic/a", "topic-a", "topic%2Fa"] {
        layout.folders.push(Some(Checkout {
            parent: 0,
            branch: branch.into(),
        }));
    }
    assert!(layout.plan_names(false).is_err());
    layout.plan_names(true).unwrap();
    for project in [false, true] {
        let paths = layout.paths(Path::new("local"), project).unwrap();
        assert_eq!(paths.len(), 4);
        for path in &paths[1..] {
            assert_eq!(path.parent().unwrap(), paths[0].join(".weft/worktrees"));
            assert!(path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("weft-"));
        }
    }
    layout.folders.push(layout.folders[1].clone());
    let paths = layout.paths(Path::new("local"), true).unwrap();
    assert_ne!(paths[1], paths[4]);
    layout.folders.truncate(2);
    layout.plan_names(false).unwrap();
    assert!(layout.paths(Path::new("local"), true).unwrap()[1].ends_with("topic-a"));
    for branch in [
        "CON".into(),
        "topic|demo".into(),
        "topic<demo>".into(),
        "topic\"demo".into(),
        format!("{}/{}", "a".repeat(128), "b".repeat(128)),
    ] {
        layout.folders[1].as_mut().unwrap().branch = branch;
        layout.plan_names(true).unwrap();
        let paths = layout.paths(Path::new("local"), true).unwrap();
        assert_eq!(paths[1].file_name().unwrap().len(), 69);
    }
}

#[test]
fn receipt_keeps_the_names_chosen_at_installation() {
    let mut layout: Layout = serde_json::from_value(serde_json::json!({
        "folders": [null, {"parent":0,"branch":"topic|demo"}], "names":{}
    }))
    .unwrap();
    let base = Path::new("copy");
    assert!(layout.paths(base, true).unwrap()[1].ends_with("topic|demo"));
    assert!(layout.plan_names(false).is_err());
    layout.plan_names(true).unwrap();
    let paths = layout.paths(base, true).unwrap();
    assert!(!paths[1].ends_with("topic|demo"));
    let saved: Layout = serde_json::from_slice(&serde_json::to_vec(&layout).unwrap()).unwrap();
    assert_eq!(paths, saved.paths(base, true).unwrap());
}

#[test]
fn relocation_keeps_the_original_run_branch_after_a_rename() {
    let mut layout = Layout::default();
    layout.folders.extend([
        None,
        Some(Checkout {
            parent: 0,
            branch: "new".into(),
        }),
    ]);
    layout.names.insert("shared".into(), 1);
    let mut meta = store::Meta::default();
    meta.timeline.parts.push(
        serde_json::from_value(serde_json::json!({
            "location": {"end": 1, "cli": "codex", "model": null, "root": "project",
                "cwd":"shared", "worktree": "old"}
        }))
        .unwrap(),
    );
    let paths = layout.paths(Path::new("copy"), true).unwrap();
    layout.relocate_thread(&mut meta, &paths).unwrap();
    let location = &meta.timeline.parts[0].location;
    assert_eq!(location.worktree.as_deref(), Some("old"));
    assert_eq!(Path::new(&location.cwd), paths[1]);
}
