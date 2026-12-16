//! Language server runtime status (`GET /api/experimental/lsp/status`, `packages/protocol/src/groups/lsp.ts`):
//! the configured servers of a location and the roots they have running or failed to initialize.

use serde_json::Value;

use crate::client::Server;
use crate::integration::location_query;

/// One language server as the status route lists it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LspStatus {
    pub name: String,
    pub running: usize,
    pub roots: Vec<LspRoot>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LspRoot {
    pub root: String,
    pub state: LspRootState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LspRootState {
    Connected,
    Error,
}

impl LspStatus {
    /// Whether any known root failed to initialize.
    pub fn failed(&self) -> bool {
        self.roots.iter().any(|root| root.state == LspRootState::Error)
    }

    /// Roots that failed to initialize, as the server names them relative to the location.
    pub fn failed_roots(&self) -> impl Iterator<Item = &str> {
        self.roots.iter().filter(|root| root.state == LspRootState::Error).map(|root| root.root.as_str())
    }
}

fn parse_root(v: &Value) -> Option<LspRoot> {
    let state = match v["state"].as_str()? {
        "connected" => LspRootState::Connected,
        "error" => LspRootState::Error,
        _ => return None,
    };
    Some(LspRoot { root: v["root"].as_str()?.to_owned(), state })
}

pub fn parse_lsp_status(v: &Value) -> Vec<LspStatus> {
    let list = v["data"].as_array().or_else(|| v.as_array()).map_or(&[][..], Vec::as_slice);
    list.iter()
        .filter_map(|item| {
            Some(LspStatus {
                name: item["name"].as_str()?.to_owned(),
                running: item["running"].as_u64().unwrap_or(0) as usize,
                roots: item["roots"].as_array().into_iter().flatten().filter_map(parse_root).collect(),
            })
        })
        .collect()
}

impl Server {
    /// `GET /api/experimental/lsp/status` (`experimental.lsp.status`): configured language
    /// servers and their running/error roots for a location.
    pub fn lsp_status(&self, dir: Option<&str>) -> Result<Vec<LspStatus>, String> {
        self.call("GET", &format!("/api/experimental/lsp/status{}", location_query(dir)), None)
            .map(|v| parse_lsp_status(&v))
    }
}
