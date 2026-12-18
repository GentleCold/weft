//! Track uploads by message, queue (-1) and draft (-2). The secondary
//! index counts aliases of one stored file, even after a directory move.
//! Rebuild only the affected position in the transaction changing it.

use anyhow::Result;
use rusqlite::{Connection, TransactionBehavior};

use super::super::outline::RECOVER;

// An invalid array, entry or path produces a sentinel. Never treat
// incomplete data as proof that a file is unused.
const PATH: &str = "CASE WHEN f.type='object' THEN
    CASE WHEN json_type(f.value,'$.path')='text' THEN f.value->>'$.path' ELSE '' END
    ELSE '' END";

fn array(column: &str) -> String {
    format!(
        "CASE WHEN NOT json_valid({column}) THEN '[null]'
        WHEN json_type({column})='array' THEN {column} ELSE '[null]' END"
    )
}

fn attachments(object: &str) -> String {
    format!(
        "CASE WHEN json_type({object},'$.attachments') IS NULL THEN NULL
        WHEN json_type({object},'$.attachments')='array' THEN {object}->'$.attachments'
        ELSE '[null]' END"
    )
}

// Rows with unknown ownership still need a check. Known prose,
// including unfinished answers with Markdown links, never owns uploads.
fn candidate(row: &str) -> String {
    format!("(({row}kind IS NULL AND {row}activity IS NULL) OR {row}activity & 16 != 0)")
}

#[derive(Default)]
struct Projection {
    schema: Vec<(String, String)>,
    fill: Vec<String>,
}

impl Projection {
    fn define(&mut self, kind: &str, name: &str, sql: String) {
        self.schema.push((
            format!("DROP {kind} IF EXISTS {name}"),
            format!("CREATE {kind} {name} {sql}"),
        ));
    }

    fn trigger(&mut self, name: &str, event: &str, sql: String) {
        self.define("TRIGGER", name, format!("AFTER {event} BEGIN {sql} END"))
    }

    // Compare the definitions, including the extraction rules, before
    // trusting any of the derived rows. Rebuild all or none.
    fn current(&self, db: &Connection) -> Result<bool> {
        let mut current = db.prepare("SELECT 1 FROM sqlite_schema WHERE sql=?1")?;
        for (_, sql) in &self.schema {
            if !current.exists([sql])? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn install(self, db: &mut Connection) -> Result<()> {
        if self.current(db)? {
            return Ok(());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (drop, _) in self.schema.iter().rev() {
            tx.execute_batch(drop)?;
        }
        for (_, create) in self.schema {
            tx.execute_batch(&create)?;
        }
        for insert in self.fill {
            tx.execute_batch(&insert)?;
        }
        tx.commit()?;
        Ok(())
    }
}

pub(crate) fn install(db: &mut Connection) -> Result<()> {
    // Candidates for deletion survive a rebuild of the derived data.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS released_uploads (path TEXT PRIMARY KEY) WITHOUT ROWID;",
    )?;
    let mut index = Projection::default();
    // Treat trailing /. and repeated separators on old paths like
    // Path::file_name(). Managed basenames always start with 32 hex digits.
    let path = if cfg!(windows) {
        "replace(path,char(92),'/')"
    } else {
        "path"
    };
    index.define(
        "TABLE",
        "upload_owners",
        format!(
            r#"(
            session TEXT NOT NULL, ord INTEGER NOT NULL, path TEXT NOT NULL,
            token TEXT GENERATED ALWAYS AS (lower(substr(json_extract(
                replace(json_array(rtrim({path},'/.')),'/','","'),'$[#-1]'),1,32))) VIRTUAL,
            PRIMARY KEY(session,ord,path)
        ) WITHOUT ROWID"#
        ),
    );
    index.define("INDEX", "upload_by_token", "ON upload_owners(token)".into());
    let files = format!(
        "CASE WHEN NOT json_valid(i.body) THEN '[null]'
         WHEN json_type(i.body,'$.kind') IS NOT 'text' THEN '[null]'
         WHEN i.body->>'$.kind'='user' THEN {} END",
        attachments("i.body")
    );
    let insert = |source: &str| {
        format!(
            "INSERT INTO upload_owners(session,ord,path)
         SELECT h.session,h.ord,{PATH}
         FROM item_outline h {source} CROSS JOIN items i USING(session,ord)
         CROSS JOIN json_each({files}) f WHERE {}",
            candidate("h.")
        )
    };
    // The existing sparse indexes cover all messages with attachments
    // (including malformed arrays) and every row with unknown ownership.
    // Avoid scanning the much larger outline to build another index.
    for (name, predicate) in [
        ("related_items", "h.parts & 1 != 0 AND h.parts & 7 != 0"),
        ("recovery_items", RECOVER),
    ] {
        let rows = insert(&format!("INDEXED BY {name}"));
        index
            .fill
            .push(format!("{rows} AND {predicate} ON CONFLICT DO NOTHING"));
    }
    let insert = insert("");
    let old = candidate("old.");
    let new = candidate("new.");
    let remove = "DELETE FROM upload_owners WHERE session=old.session AND ord=old.ord;";
    let refresh =
        format!("{insert} AND h.session=new.session AND h.ord=new.ord ON CONFLICT DO NOTHING;");
    index.trigger(
        "owner_insert",
        &format!("INSERT ON item_outline WHEN {new}"),
        refresh.clone(),
    );
    index.trigger(
        "owner_update",
        &format!("UPDATE OF kind,activity ON item_outline WHEN {old} OR {new}"),
        format!("{remove} {refresh}"),
    );
    index.trigger(
        "owner_delete",
        &format!("DELETE ON item_outline WHEN {old}"),
        remove.into(),
    );

    let queue = format!(
        "json_each({}) q CROSS JOIN json_each(
        CASE WHEN q.type='object' THEN {} ELSE '[null]' END)",
        array("queue"),
        attachments("q.value")
    );
    let draft = format!("json_each({})", array("draft_files"));
    for (table, column, ord, arrays) in [
        ("sessions", "queue", -1, queue),
        ("drafts", "draft_files", -2, draft),
    ] {
        let insert = format!(
            "INSERT INTO upload_owners(session,ord,path)
            SELECT {table}.id,{ord},{PATH} FROM {table} CROSS JOIN {arrays} f WHERE {column}!='[]'"
        );
        let remove = format!("DELETE FROM upload_owners WHERE session=old.id AND ord={ord};");
        index.fill.push(format!("{insert} ON CONFLICT DO NOTHING"));
        let refresh = format!("{insert} AND {table}.id=new.id ON CONFLICT DO NOTHING;");
        index.trigger(
            &format!("owner_{table}_insert"),
            &format!("INSERT ON {table} WHEN new.{column}!='[]'"),
            refresh.clone(),
        );
        index.trigger(
            &format!("owner_{table}_update"),
            &format!("UPDATE OF {column} ON {table} WHEN old.{column}!=new.{column}"),
            format!("{remove} {refresh}"),
        );
        index.trigger(
            &format!("owner_{table}_delete"),
            &format!("DELETE ON {table} WHEN old.{column}!='[]'"),
            remove,
        );
    }
    // Stashes occupy distinct negative slots below the queue and draft.
    let stash = format!(
        "INSERT INTO upload_owners(session,ord,path)
         SELECT session,-2-slot,{PATH} FROM stashes CROSS JOIN json_each({}) f WHERE files!='[]'",
        array("files")
    );
    index.fill.push(format!("{stash} ON CONFLICT DO NOTHING"));
    index.trigger(
        "owner_stash_insert",
        "INSERT ON stashes WHEN new.files!='[]'",
        format!("{stash} AND slot=new.slot ON CONFLICT DO NOTHING;"),
    );
    for event in ["delete", "update"] {
        index.trigger(
            &format!("owner_stash_{event}"),
            &format!("{event} ON stashes WHEN old.files!='[]'"),
            "DELETE FROM upload_owners WHERE session=old.session AND ord=-2-old.slot;".into(),
        );
    }
    index.install(db)
}
