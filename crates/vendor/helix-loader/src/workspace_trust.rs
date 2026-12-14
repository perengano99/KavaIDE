// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

#[derive(Debug, Clone, Copy)]
pub enum TrustQuery {
    Lsp,
    Dap,
    LocalConfig,
    Git,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustStatus {
    Trusted,
    Untrusted,
}

impl TrustStatus {
    pub fn is_trusted(&self) -> bool {
        matches!(self, Self::Trusted)
    }
}

#[derive(Debug, Default, Clone)]
pub struct WorkspaceTrust {
    trust_local_config: bool,
}

impl WorkspaceTrust {
    pub fn new(trust_local_config: bool) -> Self {
        Self { trust_local_config }
    }

    pub fn query_current(&self, query: TrustQuery) -> TrustStatus {
        match query {
            TrustQuery::LocalConfig if !self.trust_local_config => TrustStatus::Untrusted,
            _ => TrustStatus::Trusted,
        }
    }
}
