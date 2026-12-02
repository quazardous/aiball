-- #5677 — the name the hub gives a proxy node. NULL = the node is shown under
-- the label it advertises itself (`label`, kept in sync from the node's
-- requests); set = the moderator renamed it, and this wins over that label.
ALTER TABLE `tokens` ADD COLUMN `name` TEXT;
