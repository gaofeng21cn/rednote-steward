# Rednote Steward Documentation Index (`docs/README.md`)

Active operational, governance, and architectural guides for `rednote-steward` (`xhs-ops` CLI, MCP Server, assistant Skill, and containerized publisher node).

## 1. Setup, Container Node & Architecture

| Document | Scope |
| :--- | :--- |
| [installation.md](installation.md) | Fresh machine setup, OpenCLI/Chrome profile binding, capability evidence (`doctor`), MCP configuration, OCI upgrades, and removal |
| [CONTAINER_NODE.md](CONTAINER_NODE.md) | Zero-host-dependency, zero-focus-stealing Docker + noVNC publisher node deployment (local/residential broadband only) |
| [architecture.md](architecture.md) | Shared controller, per-account isolation, 7-field RFC 8785 Outbox, declarative `compliance_packs/`, and local state layout |

## 2. Publishing, Account Operations & Risk Governance

| Document | Scope |
| :--- | :--- |
| [publishing.md](publishing.md) | Image/video package ingestion, in-place post edits, scheduled publishing, content fingerprints, and interrupted task recovery |
| [account-governance.md](account-governance.md) | Account warmup stages, publishing/editing pacing, cooldown holds, series diversity gates, and traffic-drop circuit breakers |
| [operations.zh-CN.md](operations.zh-CN.md) | 账号日常运维（中文）：批次调度、人工交接（`link-existing`）、内容目录、指标历史、媒体血缘与备份恢复 |
| [operations.md](operations.md) | Account operations (English): batch runs, manual handoff (`link-existing`), catalog, metric snapshots, media lineage, and backup/restore |
