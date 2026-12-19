-- A "Costco" list under "Sometimes need" on the Groceries page. It works the
-- same way, so both live in reminder_items, told apart by list. A name can be
-- on both lists; within one list it is still only once.
ALTER TABLE reminder_items
  ADD COLUMN list TEXT NOT NULL DEFAULT 'sometimes' CHECK (list IN ('sometimes', 'costco'));

ALTER TABLE reminder_items DROP CONSTRAINT reminder_items_user_id_name_key_key;
ALTER TABLE reminder_items ADD CONSTRAINT reminder_items_user_list_name_key UNIQUE (user_id, list, name_key);

DROP INDEX reminder_items_user_position_idx;
CREATE INDEX reminder_items_user_list_position_idx ON reminder_items(user_id, list, position);
