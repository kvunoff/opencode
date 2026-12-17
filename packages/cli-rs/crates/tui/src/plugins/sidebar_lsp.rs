//! Foldable LSP status list for the session's location.

use opencode_api::generated::{LSPStatus, LSPStatusRootState, SessionMessageShellExit};
use opencode_plugin::abi::v2::{Node, Place, Surface};
use opencode_plugin::abi::{self, Command, Layout, Placement, Span, Wrap};
use opencode_plugin::slot;
use serde_json::json;

use super::sidebar_mcp::{section, unfolded};
use super::{hidden, kept};

pub fn plugin() -> abi::Plugin {
    abi::Plugin { id: "opencode.sidebar.lsp", setup }
}

const FOLD: &str = "sidebar.lsp.fold";
const ROOT: &str = "lsp";

fn setup(setup: &mut abi::Setup) -> Result<(), String> {
    setup.storage_key("view");
    setup.command(Command::new(FOLD), |host, _| {
        host.storage_merge("view", serde_json::Map::from_iter([("open".to_owned(), json!(!unfolded(host)))]));
    });
    setup.surface(Surface::new("lsp", Place::Slot(Placement::append(slot::SIDEBAR_CONTENT)), |cx| {
        let Some(session) = cx.input.slot.as_ref().and_then(|slot| slot.session_id.as_deref()) else {
            return hidden(ROOT);
        };
        let changed = &cx.input.changed;
        if !(changed.all || changed.local || changed.session(session) || !changed.locations.is_empty()) {
            return kept(ROOT);
        }
        // Where the TUI works while the session is not known.
        let location = cx
            .read
            .session(session)
            .map(|session| abi::LocationRef { directory: session.info.location.directory.0, workspace: None });
        let list = cx.read.lsp_status(location.as_ref()).unwrap_or_default();
        let live: Vec<&LSPStatus> = list.iter().filter(|item| is_live(item)).collect();
        if live.is_empty() {
            return hidden(ROOT);
        }
        view(&live, unfolded(cx.read)).with_id(ROOT)
    }));
    Ok(())
}

fn running_count(value: &SessionMessageShellExit) -> f64 {
    match value {
        SessionMessageShellExit::Number(number) => *number,
        SessionMessageShellExit::String(value) => match value.as_str() {
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            _ => f64::NAN,
        },
        SessionMessageShellExit::Unknown(_) => f64::NAN,
    }
}

fn is_running(item: &LSPStatus) -> bool {
    running_count(&item.running) > 0.0
        || item
            .roots
            .as_deref()
            .is_some_and(|roots| roots.iter().any(|root| root.state == LSPStatusRootState::Connected))
}

fn has_error(item: &LSPStatus) -> bool {
    item.roots.as_deref().is_some_and(|roots| roots.iter().any(|root| root.state == LSPStatusRootState::Error))
}

fn is_live(item: &LSPStatus) -> bool {
    is_running(item) || has_error(item)
}

fn view(list: &[&LSPStatus], open: bool) -> Node {
    let foldable = list.len() > 2;
    let running = list.iter().filter(|item| is_running(item) && !has_error(item)).count();
    let failed = list.iter().filter(|item| has_error(item)).count();
    let mut title = vec![Span::new("LSP").fg("text.base").bold()];
    if foldable && !open {
        let errors = match failed {
            0 => String::new(),
            1 => ", 1 error".to_owned(),
            failed => format!(", {failed} errors"),
        };
        title.push(Span::new(format!(" ({running} running{errors})")).fg("text.muted"));
    }
    section(FOLD, foldable, open, title, list.iter().map(|item| row(item)))
}

fn row(item: &LSPStatus) -> Node {
    let failed = has_error(item);
    let dot = if failed { "text.feedback.error.base" } else { "text.feedback.success.base" };
    let (label, color) = if failed { ("Error", "text.feedback.error.base") } else { ("Running", "text.muted") };
    let fixed = Layout::default().shrink(false);
    Node::row(vec![
        Node::text([Span::new("•").fg(dot)]).layout(fixed),
        Node::text([Span::new(item.name.clone()).fg("text.base").bold()])
            .wrap(Wrap::None)
            .truncate()
            .layout(Layout::default().grow().shrink(true).min_width(0)),
        Node::text([Span::new(label).fg(color)]).wrap(Wrap::None).layout(fixed),
    ])
    .gap(1)
    .layout(Layout::default().min_width(0))
}
