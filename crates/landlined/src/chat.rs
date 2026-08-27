//! Chat view of a session: a semantic message log tailed from the
//! harness's own live session file (the "hybrid" interface — see
//! docs/DESIGN.md § Session interfaces).
//!
//! The chat log is the VT screen's semantic sibling: server-side state,
//! snapshot on attach, deltas after. The tailer binds to the newest
//! session file the harness creates after spawn, then follows appends.
//! What each line MEANS is delegated to the harness descriptor
//! (crate::harness): parser families here, classification rules there.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use landline_proto::wire::SessionStatus;

use crate::harness::HarnessSpec;
use crate::session::{NewChatItem, Session};

/// All .jsonl session files currently in `dir`.
fn session_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"))
        .collect()
}

/// Cross-line parser state: subagent (sidechain) attribution.
///
/// A Task action's `input.prompt` reappears verbatim as the first user
/// message of its sidechain; from there the chain is followed by
/// uuid → parentUuid. Items on a chain carry the spawning Task's call id.
#[derive(Default)]
struct ParseState {
    /// Task call_id by prompt text, until its sidechain binds.
    pending_tasks: Vec<(String, String)>,
    /// Sidechain line uuid → owning Task call_id.
    chain: std::collections::HashMap<String, String>,
    /// call_ids of subagent spawns, so their results can be read as the
    /// launch acknowledgements they are rather than as completions.
    subagent_calls: std::collections::HashSet<String>,
    /// Harness agent id → the call_id that spawned it, read out of the
    /// launch acknowledgement. Lets a stop request name the chip it ends.
    agent_ids: std::collections::HashMap<String, String>,
    /// Messages the harness has queued and not yet taken up. Its own
    /// queue, not a guess from how busy it looks.
    queued: usize,
}

/// Parse one transcript line into zero or more chat items, per the spec's
/// parser family, classifying tool calls through its rule table.
fn parse_line(spec: &HarnessSpec, state: &mut ParseState, line: &str) -> Vec<NewChatItem> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
        return Vec::new();
    };
    match spec.transcript.format.as_str() {
        "claude-jsonl" => parse_claude(spec, state, &v),
        "pi-jsonl" => parse_pi(&v),
        other => {
            tracing::warn!("unknown parser family '{other}'");
            Vec::new()
        }
    }
}

/// Cap huge result payloads before they hit the wire; the terminal view
/// is the place to read full output.
const RESULT_TEXT_CAP: usize = 4096;

fn cap_text(text: String) -> (String, Option<bool>) {
    if text.chars().count() <= RESULT_TEXT_CAP {
        return (text, None);
    }
    (text.chars().take(RESULT_TEXT_CAP).collect(), Some(true))
}

fn text_item(role: &str, kind: &str, text: String) -> NewChatItem {
    NewChatItem {
        role: role.into(),
        kind: kind.into(),
        text,
        ..NewChatItem::default()
    }
}

/// Text of a `content` field that may be a string or an array of parts.
fn content_text(content: Option<&serde_json::Value>) -> String {
    match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(parts)) => {
            let texts: Vec<&str> = parts
                .iter()
                .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                .collect();
            if texts.is_empty() {
                serde_json::Value::Array(parts.clone()).to_string()
            } else {
                texts.join("\n")
            }
        }
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

/// The identifier following `marker`, up to the next whitespace or
/// punctuation — harness acknowledgements state ids as prose.
fn after_marker(text: &str, marker: &str) -> Option<String> {
    let rest = &text[text.find(marker)? + marker.len()..];
    let id: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    (!id.is_empty()).then_some(id)
}

/// Value of a single `<tag>…</tag>` in a task notification.
fn xml_tag<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    Some(text[start..end].trim())
}

/// A subagent completion notification: the harness delivers it as a user
/// message, but it is the *result* of the spawn action it names, not
/// something the user said. Returns the result item to attach.
fn task_notification(text: &str) -> Option<NewChatItem> {
    if !text.trim_start().starts_with("<task-notification>") {
        return None;
    }
    let call_id = xml_tag(text, "tool-use-id")?.to_string();
    let status = xml_tag(text, "status").unwrap_or("");
    let (result, truncated) = cap_text(
        xml_tag(text, "result")
            .or_else(|| xml_tag(text, "summary"))
            .unwrap_or("")
            .to_string(),
    );
    Some(NewChatItem {
        role: "tool".into(),
        kind: "action_result".into(),
        text: result,
        title: xml_tag(text, "summary").map(String::from),
        call_id: Some(call_id),
        ok: Some(status == "completed"),
        truncated,
        ..NewChatItem::default()
    })
}

fn parse_claude(
    spec: &HarnessSpec,
    state: &mut ParseState,
    v: &serde_json::Value,
) -> Vec<NewChatItem> {
    let mut out = Vec::new();
    let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
    // The harness queues messages it cannot deliver yet — including
    // subagent completions. A queued notification that is REMOVED never
    // arrives as a message: the agent was stopped. Without reading this,
    // the spawn chip waits for a result that will never come.
    if kind == "queue-operation" {
        let operation = v.get("operation").and_then(|o| o.as_str()).unwrap_or("");
        let content = v.get("content").and_then(|c| c.as_str()).unwrap_or("");
        let notification = content.contains("<task-notification>");
        // A queued subagent completion that is REMOVED never arrives as a
        // message: the agent was stopped. Without reading this, the spawn
        // chip waits for a result that will never come.
        if operation == "remove"
            && notification
            && let Some(call_id) = xml_tag(content, "tool-use-id")
        {
            out.push(NewChatItem {
                role: "tool".into(),
                kind: "action_result".into(),
                text: "stopped".into(),
                title: Some("Stopped".into()),
                call_id: Some(call_id.to_string()),
                ok: Some(false),
                ..NewChatItem::default()
            });
        }
        // Depth counts real messages only — notifications are the
        // harness's own plumbing passing through the same queue.
        if !notification {
            match operation {
                "enqueue" => state.queued += 1,
                "dequeue" | "remove" => state.queued = state.queued.saturating_sub(1),
                _ => {}
            }
        }
        return out;
    }
    // Compaction summaries surface as quiet event rows.
    if kind == "summary" {
        if let Some(summary) = v.get("summary").and_then(|x| x.as_str()) {
            out.push(NewChatItem {
                role: "system".into(),
                kind: "event".into(),
                text: summary.to_string(),
                category: Some("compaction".into()),
                title: Some("Context compacted".into()),
                ..NewChatItem::default()
            });
        }
        return out;
    }
    if kind != "user" && kind != "assistant" {
        return out;
    }
    let Some(message) = v.get("message") else {
        return out;
    };
    // Subagent attribution: bind a sidechain root to its Task by prompt
    // text, then follow uuid → parentUuid.
    let sidechain = v
        .get("isSidechain")
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    let uuid = v.get("uuid").and_then(|u| u.as_str()).unwrap_or("");
    let parent_uuid = v.get("parentUuid").and_then(|u| u.as_str()).unwrap_or("");
    let parent_task: Option<String> = if sidechain {
        let inherited = state.chain.get(parent_uuid).cloned().or_else(|| {
            // Chain root: first user message matching a pending Task prompt.
            let text = match message.get("content") {
                Some(serde_json::Value::String(t)) => Some(t.as_str()),
                Some(serde_json::Value::Array(parts)) => parts
                    .first()
                    .and_then(|p| p.get("text"))
                    .and_then(|t| t.as_str()),
                _ => None,
            };
            text.and_then(|t| {
                state
                    .pending_tasks
                    .iter()
                    .find(|(_, prompt)| prompt == t)
                    .map(|(id, _)| id.clone())
            })
        });
        if let (Some(task), false) = (&inherited, uuid.is_empty()) {
            state.chain.insert(uuid.to_string(), task.clone());
        }
        inherited
    } else {
        None
    };
    match message.get("content") {
        Some(serde_json::Value::String(text)) => {
            // A subagent completion arrives dressed as a user message; it
            // belongs to the spawn action it names, not to the transcript.
            match task_notification(text) {
                Some(item) => out.push(item),
                None => out.push(text_item(kind, "text", text.clone())),
            }
        }
        Some(serde_json::Value::Array(parts)) => {
            for part in parts {
                match part.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        let text = part.get("text").and_then(|t| t.as_str()).unwrap_or("");
                        if let Some(item) = task_notification(text) {
                            out.push(item);
                        } else if !text.is_empty() {
                            out.push(text_item(kind, "text", text.to_string()));
                        }
                    }
                    Some("thinking") => {
                        let text = part.get("thinking").and_then(|t| t.as_str()).unwrap_or("");
                        if !text.is_empty() {
                            out.push(text_item("assistant", "thinking", text.to_string()));
                        }
                    }
                    Some("tool_use") => {
                        let tool = part.get("name").and_then(|n| n.as_str()).unwrap_or("");
                        let empty = serde_json::json!({});
                        let input = part.get("input").unwrap_or(&empty);
                        let classified = spec.classify(tool, input);
                        let call_id = part.get("id").and_then(|i| i.as_str()).map(String::from);
                        if classified.category == "subagent"
                            && let Some(id) = call_id.as_deref()
                        {
                            state.subagent_calls.insert(id.to_string());
                            if let Some(prompt) = input.get("prompt").and_then(|p| p.as_str()) {
                                state
                                    .pending_tasks
                                    .push((id.to_string(), prompt.to_string()));
                            }
                        }
                        out.push(NewChatItem {
                            role: "assistant".into(),
                            kind: "action".into(),
                            text: input.to_string(),
                            tool: Some(tool.to_string()),
                            category: Some(classified.category),
                            verb: classified.verb,
                            title: Some(classified.title),
                            target: classified.target,
                            call_id,
                            ..NewChatItem::default()
                        });
                    }
                    Some("tool_result") => {
                        let text = content_text(part.get("content"));
                        let call_id = part
                            .get("tool_use_id")
                            .and_then(|i| i.as_str())
                            .map(String::from);
                        // Async subagents answer the spawn immediately with
                        // launch metadata and finish much later, via a task
                        // notification. Dropping that ack keeps the action
                        // running — which is what the agent is doing.
                        if let Some(id) = call_id.as_deref()
                            && state.subagent_calls.contains(id)
                            && let Some(agent) = after_marker(&text, "agentId: ")
                        {
                            state.agent_ids.insert(agent, id.to_string());
                            continue;
                        }
                        // A successful stop ends the agent's chip: the
                        // notification it would have produced is dropped
                        // from the queue instead of delivered.
                        if let Some(agent) = after_marker(&text, "Successfully stopped task: ")
                            && let Some(spawn_call) = state.agent_ids.get(&agent).cloned()
                        {
                            out.push(NewChatItem {
                                role: "tool".into(),
                                kind: "action_result".into(),
                                text: "stopped".into(),
                                title: Some("Stopped".into()),
                                call_id: Some(spawn_call),
                                ok: Some(false),
                                ..NewChatItem::default()
                            });
                        }
                        let (text, truncated) = cap_text(text);
                        out.push(NewChatItem {
                            role: "tool".into(),
                            kind: "action_result".into(),
                            text,
                            call_id,
                            ok: Some(
                                !part
                                    .get("is_error")
                                    .and_then(|e| e.as_bool())
                                    .unwrap_or(false),
                            ),
                            truncated,
                            ..NewChatItem::default()
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if let Some(task) = parent_task {
        for item in &mut out {
            item.parent_call_id = Some(task.clone());
        }
    }
    out
}

fn parse_pi(v: &serde_json::Value) -> Vec<NewChatItem> {
    // Best-effort: pi's SessionMessageEntry carries a message with
    // role/content; anything else is skipped until validated on real files.
    let Some(message) = v.get("message") else {
        return Vec::new();
    };
    let role = message
        .get("role")
        .and_then(|r| r.as_str())
        .unwrap_or("system");
    let text = match message.get("content") {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => return Vec::new(),
    };
    vec![text_item(role, "text", text)]
}

/// One followed file: where we are in it, and who it belongs to.
struct Tail {
    path: PathBuf,
    offset: u64,
    carry: String,
    state: ParseState,
    /// Set for a subagent's own transcript: the call that spawned it.
    /// Every item read from that file nests under that chip.
    parent_call: Option<String>,
    /// Whether anything has been read from this file yet.
    opened: bool,
}

impl Tail {
    fn new(path: PathBuf, parent_call: Option<String>) -> Self {
        Self {
            path,
            offset: 0,
            carry: String::new(),
            state: ParseState::default(),
            parent_call,
            opened: false,
        }
    }

    /// Read whatever has been appended and publish it.
    fn pump(&mut self, spec: &HarnessSpec, session: &Session) {
        let len = std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
        if len <= self.offset {
            return;
        }
        let Ok(bytes) = read_range(&self.path, self.offset, len) else {
            return;
        };
        self.offset = len;
        self.carry.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(nl) = self.carry.find('\n') {
            let line: String = self.carry.drain(..=nl).collect();
            for mut item in parse_line(spec, &mut self.state, line.trim()) {
                if let Some(call) = &self.parent_call {
                    // A subagent's transcript opens with the prompt it was
                    // given, which the parent already shows as the spawn
                    // chip's own detail — echoing it reads as the user
                    // having said it.
                    if !self.opened && item.role == "user" && item.kind == "text" {
                        self.opened = true;
                        continue;
                    }
                    self.opened = true;
                    item.parent_call_id = Some(call.clone());
                }
                session.push_chat_item(item);
            }
        }
    }
}

/// Where a session's subagents keep their own transcripts: a directory
/// named for the session, beside the session file.
fn subagent_dir(session_file: &Path) -> Option<PathBuf> {
    let stem = session_file.file_stem()?;
    Some(session_file.with_file_name(stem).join("subagents"))
}

/// Subagent transcripts that have appeared, as (file, spawning call id).
///
/// The harness writes `agent-<id>.meta.json` beside each one, naming the
/// tool call that spawned it — a structured link, so a subagent's work can
/// be attributed without reading a word of prose.
fn subagent_tails(dir: &Path, seen: &mut std::collections::HashSet<PathBuf>) -> Vec<Tail> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for path in entries.flatten().map(|e| e.path()) {
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") || seen.contains(&path) {
            continue;
        }
        let meta = path.with_extension("meta.json");
        let call = std::fs::read_to_string(&meta)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|v| {
                v.get("toolUseId")
                    .and_then(|t| t.as_str())
                    .map(String::from)
            });
        // No meta yet: the harness is still creating it, so leave the file
        // for a later pass rather than attributing it to nothing.
        let Some(call) = call else { continue };
        seen.insert(path.clone());
        tracing::info!("chat tailer following subagent {}", path.display());
        out.push(Tail::new(path, Some(call)));
    }
    out
}

/// Follow the session's transcript for its lifetime, appending chat items
/// and broadcasting deltas. Binding may take a while — the harness only
/// creates its file on first activity.
///
/// Subagents are followed the same way: each has its own transcript in the
/// same format, and the harness links it to the spawning call in a sidecar
/// meta file. Reading those files is what makes nested activity real
/// rather than inferred — the parent stream only says an agent exists.
pub fn run_tailer(session: Arc<Session>, harness: String, cwd: PathBuf) {
    let Some(spec) = crate::harness::find(&harness) else {
        tracing::warn!("unknown chat harness '{harness}'");
        return;
    };
    let dir = spec.transcript_dir(&cwd);
    // Bind only to a file that did not exist before spawn: mtime
    // heuristics mis-bind to sibling sessions sharing the project dir
    // (e.g. another live session in the same repo).
    let preexisting: std::collections::HashSet<PathBuf> = session_files(&dir).into_iter().collect();
    let path = loop {
        if let Some(p) = session_files(&dir)
            .into_iter()
            .find(|p| !preexisting.contains(p))
        {
            break p;
        }
        if session.status() != SessionStatus::Running {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    };
    tracing::info!("chat tailer bound to {}", path.display());

    let agents_dir = subagent_dir(&path);
    let mut seen_agents = std::collections::HashSet::new();
    let mut main = Tail::new(path, None);
    let mut agents: Vec<Tail> = Vec::new();
    loop {
        main.pump(&spec, &session);
        // The harness's own queue is the truth about what it has taken and
        // what is still waiting; publish the depth for the chat status.
        session.queued_messages.store(
            main.state.queued as u64,
            std::sync::atomic::Ordering::Relaxed,
        );
        if let Some(dir) = &agents_dir {
            agents.extend(subagent_tails(dir, &mut seen_agents));
        }
        for tail in &mut agents {
            tail.pump(&spec, &session);
        }
        if session.status() != SessionStatus::Running {
            return; // final reads above already drained anything pending
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn read_range(path: &Path, from: u64, to: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path)?;
    f.seek(SeekFrom::Start(from))?;
    let mut buf = vec![0u8; (to - from) as usize];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> HarnessSpec {
        crate::harness::find("claude").unwrap()
    }

    fn parse(state: &mut ParseState, line: &str) -> Vec<NewChatItem> {
        parse_line(&spec(), state, line)
    }

    #[test]
    fn claude_lines_parse_to_items() {
        let user = r#"{"type":"user","message":{"role":"user","content":"hi there"}}"#;
        let asst = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hello"},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}"#;
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"file.txt"}]}}"#;
        let skip = r#"{"type":"file-history-snapshot","data":{}}"#;
        let items = parse(&mut ParseState::default(), user);
        assert_eq!(items.len(), 1);
        assert_eq!(
            (items[0].role.as_str(), items[0].kind.as_str()),
            ("user", "text")
        );

        let items = parse(&mut ParseState::default(), asst);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].text, "hello");
        assert_eq!(items[1].kind, "action");
        assert_eq!(items[1].tool.as_deref(), Some("Bash"));
        assert_eq!(items[1].category.as_deref(), Some("command"));
        assert_eq!(items[1].verb.as_deref(), Some("Run"));
        assert_eq!(items[1].title.as_deref(), Some("ls"));
        assert_eq!(items[1].call_id.as_deref(), Some("t1"));

        let items = parse(&mut ParseState::default(), result);
        assert_eq!(items[0].kind, "action_result");
        assert_eq!(items[0].call_id.as_deref(), Some("t1"));
        assert!(parse(&mut ParseState::default(), skip).is_empty());
    }

    #[test]
    fn result_error_flag_and_truncation() {
        let err = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":"boom"}]}}"#;
        let items = parse(&mut ParseState::default(), err);
        assert_eq!(items[0].ok, Some(false));
        let big = "x".repeat(5000);
        let line = format!(
            r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t3","content":"{big}"}}]}}}}"#
        );
        let items = parse(&mut ParseState::default(), &line);
        assert_eq!(items[0].truncated, Some(true));
        assert_eq!(items[0].text.chars().count(), 4096);
        assert_eq!(items[0].ok, Some(true));
    }

    #[test]
    fn sidechain_items_nest_under_task() {
        let mut st = ParseState::default();
        let task = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"task1","name":"Task","input":{"description":"scan","subagent_type":"Explore","prompt":"find the bug"}}]}}"#;
        let root = r#"{"type":"user","isSidechain":true,"uuid":"u1","parentUuid":null,"message":{"role":"user","content":"find the bug"}}"#;
        let child = r#"{"type":"assistant","isSidechain":true,"uuid":"u2","parentUuid":"u1","message":{"content":[{"type":"text","text":"looking"}]}}"#;
        let items = parse(&mut st, task);
        assert_eq!(items[0].category.as_deref(), Some("subagent"));
        let items = parse(&mut st, root);
        assert_eq!(items[0].parent_call_id.as_deref(), Some("task1"));
        let items = parse(&mut st, child);
        assert_eq!(items[0].parent_call_id.as_deref(), Some("task1"));
        assert_eq!(items[0].text, "looking");
    }

    #[test]
    fn summary_becomes_compaction_event() {
        let line = r#"{"type":"summary","summary":"We fixed the drawer.","leafUuid":"x"}"#;
        let items = parse(&mut ParseState::default(), line);
        assert_eq!(items[0].kind, "event");
        assert_eq!(items[0].category.as_deref(), Some("compaction"));
        assert_eq!(items[0].text, "We fixed the drawer.");
    }

    #[test]
    fn async_subagent_stays_running_until_its_notification() {
        let mut st = ParseState::default();
        let spawn = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"description":"scan","subagent_type":"general-purpose","prompt":"go"}}]}}"#;
        let launched = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":[{"type":"text","text":"Async agent launched successfully. agentId: x1"}]}]}}"#;
        let note = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<task-notification>\\n<task-id>x1</task-id>\\n<tool-use-id>a1</tool-use-id>\\n<status>completed</status>\\n<summary>Agent \\\"scan\\\" finished</summary>\\n<result>ALL DONE</result>\\n</task-notification>\"}}";

        let items = parse(&mut st, spawn);
        assert_eq!(items[0].category.as_deref(), Some("subagent"));
        assert_eq!(items[0].call_id.as_deref(), Some("a1"));
        // The launch ack is not a result: the agent is still working.
        assert!(parse(&mut st, launched).is_empty());
        let items = parse(&mut st, note);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "action_result");
        assert_eq!(items[0].call_id.as_deref(), Some("a1"));
        assert_eq!(items[0].ok, Some(true));
        assert_eq!(items[0].text, "ALL DONE");
        assert_eq!(items[0].title.as_deref(), Some("Agent \"scan\" finished"));
    }

    #[test]
    fn stopped_subagent_stops_waiting() {
        let mut st = ParseState::default();
        let spawn = serde_json::json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"a1","name":"Agent",
             "input":{"description":"spin","prompt":"go"}}]}});
        let launched = serde_json::json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"a1","content":[
                {"type":"text",
                 "text":"Async agent launched successfully.\nagentId: zz9 (internal ID)"}]}]}});
        let stopped = serde_json::json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"s1",
             "content":"{\"message\":\"Successfully stopped task: zz9 (spin)\"}"}]}});
        parse(&mut st, &spawn.to_string());
        assert!(parse(&mut st, &launched.to_string()).is_empty());
        let items = parse(&mut st, &stopped.to_string());
        let ended = items
            .iter()
            .find(|i| i.call_id.as_deref() == Some("a1"))
            .expect("spawn chip resolved");
        assert_eq!(ended.kind, "action_result");
        assert_eq!(ended.ok, Some(false));
    }

    #[test]
    fn dropped_notification_stops_waiting() {
        let note = "<task-notification>\n<tool-use-id>a7</tool-use-id>\n\
                    <status>completed</status>\n</task-notification>";
        let removed = serde_json::json!({
            "type":"queue-operation","operation":"remove","content":note});
        let items = parse(&mut ParseState::default(), &removed.to_string());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].call_id.as_deref(), Some("a7"));
        assert_eq!(items[0].ok, Some(false));
        // An enqueue is not a delivery and produces nothing.
        let queued = serde_json::json!({
            "type":"queue-operation","operation":"enqueue","content":note});
        assert!(parse(&mut ParseState::default(), &queued.to_string()).is_empty());
    }

    #[test]
    fn tool_result_parts_read_as_text() {
        let line = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":[{"type":"text","text":"line one"},{"type":"text","text":"line two"}]}]}}"#;
        let items = parse(&mut ParseState::default(), line);
        assert_eq!(items[0].text, "line one\nline two");
    }

    #[test]
    fn thinking_blocks_surface() {
        let line = r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"pondering..."}]}}"#;
        let items = parse(&mut ParseState::default(), line);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, "thinking");
        assert_eq!(items[0].text, "pondering...");
    }
}
