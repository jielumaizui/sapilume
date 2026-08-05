-- F0 cross-slice repair: connection state must come from a bridge lifecycle
-- actually observed by this core epoch, not from the mere existence of a
-- binding or an open AgentSession row.  The binding remembers which exact
-- installed plugin definition produced a successful Hook handshake; Codex
-- plugin changes therefore require a fresh observation before the UI can
-- report the connector as trusted again.

ALTER TABLE uc_local_agent_bindings
  ADD COLUMN observed_plugin_definition_digest TEXT;
